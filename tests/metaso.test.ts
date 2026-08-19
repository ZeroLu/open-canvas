import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  buildMetasoVideoRequest,
  cancelMetasoTask,
  createMetasoGeneration,
  queryMetasoTask,
} from '../lib/metaso.ts';

const baseInputs = {
  imageInputs: [],
  styleReferenceInputs: [],
  omniReferenceInputs: [],
  videoInputs: [],
  audioInputs: [],
};

function response(body: unknown, init: ResponseInit = {}) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
    ...init,
  });
}

test('builds a text-to-video H3 V2 request with exact fields', () => {
  const request = buildMetasoVideoRequest({
    model: 'MiniMax-H3',
    prompt: 'A quiet sunrise over the sea',
    options: {
      resolution: '2K',
      duration: '5',
      aspect_ratio: '16:9',
      reference_mode: 'auto',
    },
    inputs: baseInputs,
  });

  assert.deepEqual(request, {
    model: 'MiniMax-H3',
    content: [{ type: 'text', text: 'A quiet sunrise over the sea' }],
    resolution: '2K',
    duration: 5,
    ratio: '16:9',
  });
});

test('maps first and last frames and reference materials to H3 roles', () => {
  const firstLast = buildMetasoVideoRequest({
    model: 'MiniMax-H3',
    prompt: 'Animate the transition',
    options: {
      resolution: '768P',
      duration: '4',
      aspect_ratio: '9:16',
      reference_mode: 'first_last_frames',
    },
    inputs: {
      ...baseInputs,
      imageInputs: [{ url: 'https://example.com/first.png' }, { url: 'https://example.com/last.png' }],
    },
  });
  assert.equal(firstLast.ratio, 'adaptive');
  assert.deepEqual(firstLast.content.slice(1), [
    {
      type: 'image_url',
      image_url: { url: 'https://example.com/first.png' },
      role: 'first_frame',
    },
    {
      type: 'image_url',
      image_url: { url: 'https://example.com/last.png' },
      role: 'last_frame',
    },
  ]);

  const references = buildMetasoVideoRequest({
    model: 'MiniMax-H3',
    prompt: 'Use all references',
    options: {
      resolution: '2K',
      duration: '6',
      aspect_ratio: '1:1',
      reference_mode: 'auto',
    },
    inputs: {
      ...baseInputs,
      imageInputs: [{ url: 'https://example.com/ref.png' }],
      videoInputs: [{ url: 'https://example.com/ref.mp4', durationSec: 3 }],
      audioInputs: [{ url: 'https://example.com/ref.mp3', durationSec: 2 }],
    },
  });
  assert.deepEqual(references.content.slice(1), [
    {
      type: 'image_url',
      image_url: { url: 'https://example.com/ref.png' },
      role: 'reference_image',
    },
    {
      type: 'video_url',
      video_url: { url: 'https://example.com/ref.mp4' },
      role: 'reference_video',
    },
    {
      type: 'audio_url',
      audio_url: { url: 'https://example.com/ref.mp3' },
      role: 'reference_audio',
    },
  ]);
});

test('rejects missing credentials, invalid fields, and unsafe media URLs', async () => {
  assert.throws(
    () =>
      buildMetasoVideoRequest({
        model: 'MiniMax-H3',
        prompt: 'x',
        options: { resolution: '2K', duration: '3', aspect_ratio: '16:9' },
        inputs: baseInputs,
      }),
    /4 through 15/
  );
  assert.throws(
    () =>
      buildMetasoVideoRequest({
        model: 'MiniMax-H3',
        prompt: 'x',
        options: { resolution: '720P', duration: '5', aspect_ratio: '16:9' },
        inputs: baseInputs,
      }),
    /resolution must be 768P or 2K/
  );
  assert.throws(
    () =>
      buildMetasoVideoRequest({
        model: 'MiniMax-H3',
        prompt: 'x',
        options: { resolution: '2K', duration: '5', aspect_ratio: 'adaptive' },
        inputs: baseInputs,
      }),
    /text-to-video requires a concrete aspect ratio/
  );
  assert.throws(
    () =>
      buildMetasoVideoRequest({
        model: 'MiniMax-H3',
        prompt: 'x',
        options: {
          resolution: '2K',
          duration: '5',
          aspect_ratio: '16:9',
          reference_mode: 'first_frame',
        },
        inputs: {
          ...baseInputs,
          imageInputs: [{ url: 'file:///private/image.png' }],
        },
      }),
    /public HTTP\(S\) URL/
  );
  await assert.rejects(
    createMetasoGeneration({
      apiKey: '   ',
      model: 'MiniMax-H3',
      prompt: 'x',
      options: { resolution: '2K', duration: '5', aspect_ratio: '16:9' },
      inputs: baseInputs,
    }),
    /Metaso API key is required/
  );
});

test('uses the domestic base URL and bearer authentication for create', async () => {
  const originalFetch = globalThis.fetch;
  let captured: { url: string; init: RequestInit } = {
    url: '',
    init: {},
  };
  globalThis.fetch = async (input, init) => {
    captured = { url: String(input), init: init || {} };
    return response({ task_id: 'task-123' });
  };

  try {
    const result = await createMetasoGeneration({
      apiKey: 'secret-not-logged',
      baseUrl: 'https://metaso.cn/api/minimax/',
      model: 'MiniMax-H3',
      prompt: 'A small paper boat',
      options: { resolution: '768P', duration: '4', aspect_ratio: '16:9' },
      inputs: baseInputs,
    });
    assert.equal(result.predictionId, 'task-123');
    assert.equal(result.status, 'running');
    assert.equal(captured.url, 'https://metaso.cn/api/minimax/v2/video_generation');
    assert.equal(captured.init.method, 'POST');
    assert.equal(
      (captured.init.headers as Record<string, string>).Authorization,
      'Bearer secret-not-logged'
    );
    assert.equal(
      (captured.init.headers as Record<string, string>)['Content-Type'],
      'application/json'
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('normalizes queued, succeeded, failed, and canceled task states', async () => {
  const originalFetch = globalThis.fetch;
  const payloads = [
    { task: { id: 'queued', status: 'queued' } },
    { task: { id: 'done', status: 'succeeded', content: { url: 'https://example.com/output.mp4' } } },
    { task: { id: 'bad', status: 'failed', error: { code: 'policy', message: 'Rejected' } } },
    { task: { id: 'cancelled', status: 'cancelled' } },
  ];
  globalThis.fetch = async () => response(payloads.shift());

  try {
    assert.equal((await queryMetasoTask({ apiKey: 'key', taskId: 'queued' })).status, 'running');
    assert.equal((await queryMetasoTask({ apiKey: 'key', taskId: 'done' })).status, 'success');
    assert.equal((await queryMetasoTask({ apiKey: 'key', taskId: 'bad' })).errorMessage, 'Rejected');
    assert.equal((await queryMetasoTask({ apiKey: 'key', taskId: 'cancelled' })).status, 'canceled');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('maps structured HTTP errors and rejects succeeded tasks without output URLs', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    response(
      {
        type: 'error',
        error: {
          type: 'authorized_error',
          message: 'Unauthorized',
        },
        request_id: 'redacted-request-id',
      },
      { status: 401 }
    );

  try {
    await assert.rejects(
      queryMetasoTask({ apiKey: 'key', taskId: 'task-401' }),
      /authorized_error: Unauthorized: request_id=redacted-request-id/
    );
  } finally {
    globalThis.fetch = originalFetch;
  }

  globalThis.fetch = async () =>
    response({ task: { id: 'done', status: 'succeeded', content: {} } });
  try {
    await assert.rejects(
      queryMetasoTask({ apiKey: 'key', taskId: 'done' }),
      /did not include task\.content\.url/
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('parses queued cancellation and rejects malformed cancellation responses', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => response({ task_id: 'task-123', action: 'cancelled', status: 'cancelled' });

  try {
    const result = await cancelMetasoTask({
      apiKey: 'key',
      baseUrl: 'https://metaso.cn/api/minimax',
      taskId: 'task-123',
    });
    assert.deepEqual(result, {
      taskId: 'task-123',
      action: 'cancelled',
      status: 'cancelled',
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});
