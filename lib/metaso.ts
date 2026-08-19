export const DEFAULT_METASO_BASE_URL = 'https://metaso.cn/api/minimax/';
export const METASO_H3_MODEL = 'MiniMax-H3';

const METASO_RATIOS = new Set([
  'adaptive',
  '21:9',
  '16:9',
  '4:3',
  '1:1',
  '3:4',
  '9:16',
]);
const METASO_RESOLUTIONS = new Set(['768P', '2K']);
const METASO_REFERENCE_MODES = new Set([
  'auto',
  'first_frame',
  'first_last_frames',
  'omni_reference',
]);

export type MetasoMediaInput = {
  url: string;
  durationSec?: number;
};

export type MetasoGenerationInputs = {
  imageInputs: MetasoMediaInput[];
  styleReferenceInputs?: MetasoMediaInput[];
  omniReferenceInputs?: MetasoMediaInput[];
  videoInputs: MetasoMediaInput[];
  audioInputs: MetasoMediaInput[];
};

export type MetasoTaskStatus = 'running' | 'success' | 'error' | 'canceled';

type MetasoTask = {
  id?: unknown;
  status?: unknown;
  error?: unknown;
  content?: {
    url?: unknown;
  } | null;
};

function normalizeBaseUrl(baseUrl?: string) {
  const value = (baseUrl || DEFAULT_METASO_BASE_URL).trim();
  return (value || DEFAULT_METASO_BASE_URL).replace(/\/+$/, '');
}

function buildMetasoUrl(baseUrl: string | undefined, path: string) {
  return `${normalizeBaseUrl(baseUrl)}/${path.replace(/^\/+/, '')}`;
}

function requireApiKey(apiKey: string) {
  const normalized = apiKey.trim();
  if (!normalized) {
    throw new Error('Metaso API key is required. Open Settings and save your key first.');
  }
  return normalized;
}

function getHeaders(apiKey: string, hasJsonBody = false) {
  return {
    Authorization: `Bearer ${requireApiKey(apiKey)}`,
    ...(hasJsonBody ? { 'Content-Type': 'application/json' } : {}),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function getString(value: unknown) {
  return typeof value === 'string' ? value.trim() : '';
}

function getErrorMessage(payload: unknown, status: number) {
  if (isRecord(payload) && isRecord(payload.error)) {
    const type = getString(payload.error.type);
    const message = getString(payload.error.message);
    const requestId = getString(payload.request_id);
    const parts = [type, message].filter(Boolean);
    if (requestId) {
      parts.push(`request_id=${requestId}`);
    }
    if (parts.length > 0) {
      return parts.join(': ');
    }
  }

  if (isRecord(payload) && getString(payload.message)) {
    return getString(payload.message);
  }

  return `Metaso request failed with status ${status}`;
}

async function metasoJsonRequest<T>({
  apiKey,
  baseUrl,
  path,
  method = 'GET',
  body,
}: {
  apiKey: string;
  baseUrl?: string;
  path: string;
  method?: 'GET' | 'POST' | 'DELETE';
  body?: unknown;
}): Promise<T> {
  const response = await fetch(buildMetasoUrl(baseUrl, path), {
    method,
    headers: getHeaders(apiKey, method === 'POST'),
    body: method === 'POST' ? JSON.stringify(body) : undefined,
  });
  const payload = await response.json().catch(() => null);

  if (!response.ok) {
    throw new Error(getErrorMessage(payload, response.status));
  }

  return payload as T;
}

function normalizeMediaUrl(value: string, label: string) {
  const url = value.trim();
  if (!url) {
    throw new Error(`${label} URL is required`);
  }

  if (url.startsWith('data:') || url.startsWith('mm_file://')) {
    return url;
  }

  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('unsupported protocol');
    }
  } catch {
    throw new Error(`${label} must be a public HTTP(S) URL, data URI, or mm_file reference`);
  }

  return url;
}

function normalizeInputs(inputs: MetasoGenerationInputs) {
  const imageInputs = [
    ...(inputs.imageInputs || []),
    ...(inputs.styleReferenceInputs || []),
    ...(inputs.omniReferenceInputs || []),
  ];
  const videoInputs = inputs.videoInputs || [];
  const audioInputs = inputs.audioInputs || [];

  if (imageInputs.length > 9) {
    throw new Error('Metaso H3 supports at most 9 reference images');
  }
  if (videoInputs.length > 3) {
    throw new Error('Metaso H3 supports at most 3 reference videos');
  }
  if (audioInputs.length > 3) {
    throw new Error('Metaso H3 supports at most 3 reference audio files');
  }

  const normalizedImages = imageInputs.map((item) => ({
    ...item,
    url: normalizeMediaUrl(item.url, 'Image input'),
  }));
  const normalizedVideos = videoInputs.map((item) => ({
    ...item,
    url: normalizeMediaUrl(item.url, 'Video input'),
  }));
  const normalizedAudio = audioInputs.map((item) => ({
    ...item,
    url: normalizeMediaUrl(item.url, 'Audio input'),
  }));

  const totalVideoDuration = normalizedVideos.reduce(
    (total, item) => total + (typeof item.durationSec === 'number' ? item.durationSec : 0),
    0
  );
  if (normalizedVideos.some((item) => item.durationSec !== undefined && (item.durationSec < 2 || item.durationSec > 15))) {
    throw new Error('Each Metaso H3 reference video must be between 2 and 15 seconds');
  }
  if (totalVideoDuration > 15) {
    throw new Error('Metaso H3 reference video duration cannot exceed 15 seconds in total');
  }
  if (normalizedAudio.some((item) => item.durationSec !== undefined && (item.durationSec < 2 || item.durationSec > 15))) {
    throw new Error('Each Metaso H3 reference audio file must be between 2 and 15 seconds');
  }

  return {
    imageInputs: normalizedImages,
    videoInputs: normalizedVideos,
    audioInputs: normalizedAudio,
  };
}

function buildContent({
  prompt,
  options,
  inputs,
}: {
  prompt: string;
  options: Record<string, unknown>;
  inputs: MetasoGenerationInputs;
}) {
  const normalizedPrompt = prompt.trim();
  if (!normalizedPrompt) {
    throw new Error('Metaso H3 requires a non-empty prompt');
  }
  if (normalizedPrompt.length > 7000) {
    throw new Error('Metaso H3 prompts must be 7000 characters or fewer');
  }

  const requestedReferenceMode = getString(options.reference_mode) || 'auto';
  if (!METASO_REFERENCE_MODES.has(requestedReferenceMode)) {
    throw new Error('Metaso H3 reference mode is invalid');
  }
  const referenceMode =
    requestedReferenceMode === 'omni_reference'
      ? 'auto'
      : requestedReferenceMode;

  const normalized = normalizeInputs(inputs);
  const imageInputs = normalized.imageInputs;
  const videoInputs = normalized.videoInputs;
  const audioInputs = normalized.audioInputs;
  const hasNonImageReference = videoInputs.length > 0 || audioInputs.length > 0;
  const content: Array<Record<string, unknown>> = [
    { type: 'text', text: normalizedPrompt },
  ];

  if (referenceMode === 'first_frame') {
    if (imageInputs.length !== 1 || hasNonImageReference) {
      throw new Error('Metaso H3 first-frame mode requires exactly one image and no video or audio references');
    }
    content.push({
      type: 'image_url',
      image_url: { url: imageInputs[0].url },
      role: 'first_frame',
    });
    return { content, hasFirstLastFrame: true };
  }

  if (referenceMode === 'first_last_frames') {
    if (imageInputs.length < 1 || imageInputs.length > 2 || hasNonImageReference) {
      throw new Error('Metaso H3 first-and-last-frame mode requires one or two images and no video or audio references');
    }
    content.push({
      type: 'image_url',
      image_url: { url: imageInputs[0].url },
      role: 'first_frame',
    });
    if (imageInputs[1]) {
      content.push({
        type: 'image_url',
        image_url: { url: imageInputs[1].url },
        role: 'last_frame',
      });
    }
    return { content, hasFirstLastFrame: true };
  }

  if (!hasNonImageReference && imageInputs.length === 1) {
    content.push({
      type: 'image_url',
      image_url: { url: imageInputs[0].url },
      role: 'first_frame',
    });
    return { content, hasFirstLastFrame: true };
  }

  if (!hasNonImageReference && imageInputs.length === 2) {
    content.push(
      {
        type: 'image_url',
        image_url: { url: imageInputs[0].url },
        role: 'first_frame',
      },
      {
        type: 'image_url',
        image_url: { url: imageInputs[1].url },
        role: 'last_frame',
      }
    );
    return { content, hasFirstLastFrame: true };
  }

  for (const item of imageInputs) {
    content.push({
      type: 'image_url',
      image_url: { url: item.url },
      role: 'reference_image',
    });
  }
  for (const item of videoInputs) {
    content.push({
      type: 'video_url',
      video_url: { url: item.url },
      role: 'reference_video',
    });
  }
  for (const item of audioInputs) {
    content.push({
      type: 'audio_url',
      audio_url: { url: item.url },
      role: 'reference_audio',
    });
  }

  return { content, hasFirstLastFrame: false };
}

export function buildMetasoVideoRequest({
  model,
  prompt,
  options,
  inputs,
}: {
  model: string;
  prompt: string;
  options: Record<string, unknown>;
  inputs: MetasoGenerationInputs;
}) {
  if (model.trim() !== METASO_H3_MODEL) {
    throw new Error(`Metaso H3 requires model ${METASO_H3_MODEL}`);
  }

  const resolution = getString(options.resolution);
  if (!METASO_RESOLUTIONS.has(resolution)) {
    throw new Error('Metaso H3 resolution must be 768P or 2K');
  }

  const durationValue = getString(options.duration);
  const duration = Number(durationValue);
  if (!Number.isInteger(duration) || duration < 4 || duration > 15) {
    throw new Error('Metaso H3 duration must be an integer from 4 through 15 seconds');
  }

  const { content, hasFirstLastFrame } = buildContent({ prompt, options, inputs });
  const requestedRatio = getString(options.aspect_ratio) || getString(options.ratio);
  const ratio = hasFirstLastFrame ? 'adaptive' : requestedRatio || 'adaptive';
  if (!METASO_RATIOS.has(ratio)) {
    throw new Error('Metaso H3 aspect ratio is invalid');
  }
  if (!hasFirstLastFrame && content.length === 1 && ratio === 'adaptive') {
    throw new Error('Metaso H3 text-to-video requires a concrete aspect ratio');
  }

  const body = {
    model: METASO_H3_MODEL,
    content,
    resolution,
    duration,
    ratio,
  };
  if (JSON.stringify(body).length > 64 * 1024 * 1024) {
    throw new Error('Metaso H3 request body exceeds the 64 MB limit');
  }

  return body;
}

function normalizeTaskStatus(status: unknown): MetasoTaskStatus {
  switch (getString(status)) {
    case 'succeeded':
      return 'success';
    case 'failed':
      return 'error';
    case 'cancelled':
      return 'canceled';
    case 'queued':
    case 'running':
      return 'running';
    default:
      throw new Error('Metaso returned an unknown task status');
  }
}

function taskIdFromPayload(payload: unknown) {
  const taskId = isRecord(payload) ? getString(payload.task_id) : '';
  if (!taskId) {
    throw new Error('Metaso response did not include a task_id');
  }
  return taskId;
}

export async function createMetasoGeneration({
  apiKey,
  baseUrl,
  model,
  prompt,
  options,
  inputs,
}: {
  apiKey: string;
  baseUrl?: string;
  model: string;
  prompt: string;
  options: Record<string, unknown>;
  inputs: MetasoGenerationInputs;
}) {
  const body = buildMetasoVideoRequest({ model, prompt, options, inputs });
  const payload = await metasoJsonRequest<unknown>({
    apiKey,
    baseUrl,
    path: '/v2/video_generation',
    method: 'POST',
    body,
  });

  return {
    predictionId: taskIdFromPayload(payload),
    status: 'running' as const,
    outputMediaUrl: '',
  };
}

export async function queryMetasoTask({
  apiKey,
  baseUrl,
  taskId,
}: {
  apiKey: string;
  baseUrl?: string;
  taskId: string;
}) {
  const normalizedTaskId = taskId.trim();
  if (!normalizedTaskId) {
    throw new Error('Metaso task ID is required');
  }

  const payload = await metasoJsonRequest<{ task?: MetasoTask }>({
    apiKey,
    baseUrl,
    path: `/v2/query/video_generation/${encodeURIComponent(normalizedTaskId)}`,
  });
  const task = payload.task;
  if (!task || typeof task !== 'object') {
    throw new Error('Metaso query response did not include a task');
  }

  const status = normalizeTaskStatus(task.status);
  const predictionId = getString(task.id) || normalizedTaskId;
  const outputMediaUrl = getString(task.content?.url);
  if (status === 'success' && !outputMediaUrl) {
    throw new Error('Metaso succeeded task did not include task.content.url');
  }

  const errorMessage = isRecord(task.error)
    ? getString(task.error.message) || getString(task.error.code)
    : getString(task.error);

  return {
    predictionId,
    status,
    outputMediaUrl: status === 'success' ? outputMediaUrl : '',
    errorMessage,
    task,
  };
}

export async function cancelMetasoTask({
  apiKey,
  baseUrl,
  taskId,
}: {
  apiKey: string;
  baseUrl?: string;
  taskId: string;
}) {
  const normalizedTaskId = taskId.trim();
  if (!normalizedTaskId) {
    throw new Error('Metaso task ID is required');
  }

  const payload = await metasoJsonRequest<{
    task_id?: unknown;
    action?: unknown;
    status?: unknown;
  }>({
    apiKey,
    baseUrl,
    path: `/v2/video_generation/${encodeURIComponent(normalizedTaskId)}`,
    method: 'DELETE',
  });
  const status = getString(payload.status);
  if (status !== 'cancelled' && status !== 'deleted') {
    throw new Error('Metaso cancel response returned an unexpected status');
  }

  return {
    taskId: getString(payload.task_id) || normalizedTaskId,
    action: getString(payload.action),
    status,
  };
}
