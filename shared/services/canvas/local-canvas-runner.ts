import {
  createCyberbaraGeneration,
  queryCyberbaraTask,
  runCyberbaraText,
} from '@/lib/cyberbara';
import { createMetasoGeneration, queryMetasoTask } from '@/lib/metaso';
import type { ProviderSettings } from '@/lib/types';
import {
  buildCanvasNodeTaskDescriptor,
  type CanvasMediaTaskDescriptor,
  type CanvasTextTaskDescriptor,
} from '@/shared/lib/canvas/execution';
import {
  getCanvasNodeById,
  normalizeCanvasNodeData,
  type CanvasNodeMedia,
  type CanvasNodePatch,
} from '@/shared/lib/canvas/types';
import {
  applyLocalCanvasNodePatch,
  createLocalCanvasRun,
  findLocalCanvasDocumentById,
  findLocalCanvasRun,
  updateLocalCanvasRun,
} from '@/shared/models/local-canvas-store';

function nowIso() {
  return new Date().toISOString();
}

function getProviderMessage(settings: ProviderSettings, provider: string) {
  if (provider === 'metaso' && !settings.metasoApiKey.trim()) {
    throw new Error('Metaso API key is required. Open Settings and save your key first.');
  }

  if (provider === 'cyberbara' && !settings.cyberbaraApiKey.trim()) {
    throw new Error('Cyberbara API key is required. Open Settings and save your key first.');
  }

  if (provider !== 'metaso' && provider !== 'cyberbara') {
    throw new Error(`Provider ${provider} is not available in the local canvas runner.`);
  }
}

function buildInputSummary(inputs: CanvasMediaTaskDescriptor['inputs'] | CanvasTextTaskDescriptor['inputs']) {
  return {
    textInputs: inputs.textInputs.length,
    imageInputs: inputs.imageInputs.map((item) => item.url),
    styleReferenceInputs: inputs.styleReferenceInputs.map((item) => item.url),
    omniReferenceInputs: inputs.omniReferenceInputs.map((item) => item.url),
    videoInputs: inputs.videoInputs.map((item) => item.url),
    audioInputs: inputs.audioInputs.map((item) => item.url),
  };
}

function createGeneratedMedia(url: string, nodeType: 'image' | 'video'): CanvasNodeMedia {
  return {
    url,
    source: 'generated',
    mimeType: nodeType === 'image' ? 'image/png' : 'video/mp4',
  };
}

function getPrimaryMediaInput(descriptor: CanvasMediaTaskDescriptor) {
  if (descriptor.inputs.videoInputs[0]?.url) {
    return {
      mediaUrl: descriptor.inputs.videoInputs[0].url,
      mediaKind: 'video' as const,
    };
  }

  if (descriptor.inputs.imageInputs[0]?.url) {
    return {
      mediaUrl: descriptor.inputs.imageInputs[0].url,
      mediaKind: 'image' as const,
    };
  }

  if (descriptor.inputs.styleReferenceInputs[0]?.url) {
    return {
      mediaUrl: descriptor.inputs.styleReferenceInputs[0].url,
      mediaKind: 'image' as const,
    };
  }

  if (descriptor.inputs.omniReferenceInputs[0]?.url) {
    return {
      mediaUrl: descriptor.inputs.omniReferenceInputs[0].url,
      mediaKind: 'image' as const,
    };
  }

  return {
    mediaUrl: null,
    mediaKind: null,
  };
}

export async function executeLocalCanvasNode({
  canvasId,
  nodeId,
  revision,
  triggerType,
  settings,
}: {
  canvasId: string;
  nodeId: string;
  revision: number;
  triggerType: 'manual' | 'retry';
  settings: ProviderSettings;
}) {
  const canvas = await findLocalCanvasDocumentById(canvasId);
  if (!canvas) {
    throw new Error('canvas not found');
  }

  if (canvas.revision !== revision) {
    throw new Error('revision_conflict');
  }

  const node = getCanvasNodeById(canvas.graph, nodeId);
  if (!node) {
    throw new Error('node_not_found');
  }

  const descriptor = buildCanvasNodeTaskDescriptor(canvas.graph, nodeId);
  if ('kind' in descriptor === false) {
    throw new Error(descriptor.message);
  }

  const executionProvider =
    descriptor.kind === 'media' && descriptor.provider === 'metaso'
      ? 'metaso'
      : 'cyberbara';
  getProviderMessage(settings, executionProvider);

  const nodeData = normalizeCanvasNodeData(node.type, node.data);
  const run = await createLocalCanvasRun({
    canvasId,
    userId: 'local-user',
    nodeId,
    nodeType: nodeData.nodeType,
    status: 'running',
    triggerType,
    scene: descriptor.scene,
    provider: executionProvider,
    model: descriptor.model,
    prompt: descriptor.prompt,
    aiTaskId: null,
    costCredits: 0,
    inputSummary: buildInputSummary(descriptor.inputs),
    requestPayload:
      descriptor.kind === 'text'
        ? {
            model: descriptor.model,
            prompt: descriptor.prompt,
          }
        : {
            model: descriptor.publicModel,
            prompt: descriptor.prompt,
            options: descriptor.options,
            scene: descriptor.scene,
          },
    responsePayload: null,
    outputAsset: null,
    errorCode: null,
    errorMessage: null,
    finishedAt: null,
  });

  if (descriptor.kind === 'text') {
    const result = await runCyberbaraText({
      apiKey: settings.cyberbaraApiKey,
      model: descriptor.model,
      prompt: descriptor.userMessage,
      contextText: [],
      imageUrls: descriptor.inputs.imageInputs.map((item) => item.url),
    });

    const completedAt = nowIso();
    await updateLocalCanvasRun({
      canvasId,
      runId: run.id,
      status: 'success',
      responsePayload:
        result.payload && typeof result.payload === 'object'
          ? (result.payload as Record<string, unknown>)
          : null,
      finishedAt: completedAt,
    });

    const nodePatch: CanvasNodePatch = {
      nodeId,
      status: 'success',
      errorMessage: null,
      lastRunId: run.id,
      lastCompletedAt: completedAt,
      lastScene: descriptor.scene,
      costCredits: 0,
      plainText: result.text,
    };
    const updatedCanvas = await applyLocalCanvasNodePatch({ canvasId, patch: nodePatch });
    if (!updatedCanvas) {
      throw new Error('canvas patch failed');
    }

    const completedRun = await findLocalCanvasRun({ canvasId, runId: run.id });
    return {
      run: completedRun || { ...run, status: 'success', finishedAt: completedAt },
      nodePatch,
      revision: updatedCanvas.revision,
    };
  }

  if (nodeData.nodeType === 'audio') {
    throw new Error('Audio generation is not wired into the local OSS shell yet.');
  }

  const mediaDescriptor = descriptor as CanvasMediaTaskDescriptor;
  const { mediaUrl, mediaKind } = getPrimaryMediaInput(mediaDescriptor);
  const result =
    mediaDescriptor.provider === 'metaso'
      ? await createMetasoGeneration({
          apiKey: settings.metasoApiKey,
          model: mediaDescriptor.model,
          prompt: mediaDescriptor.prompt,
          options: mediaDescriptor.options,
          inputs: {
            imageInputs: mediaDescriptor.inputs.imageInputs,
            styleReferenceInputs: mediaDescriptor.inputs.styleReferenceInputs,
            omniReferenceInputs: mediaDescriptor.inputs.omniReferenceInputs,
            videoInputs: mediaDescriptor.inputs.videoInputs,
            audioInputs: mediaDescriptor.inputs.audioInputs,
          },
        })
      : await createCyberbaraGeneration({
          apiKey: settings.cyberbaraApiKey,
          baseUrl: settings.cyberbaraBaseUrl,
          nodeType: nodeData.nodeType === 'image' ? 'image' : 'video',
          model: mediaDescriptor.publicModel,
          prompt: mediaDescriptor.prompt,
          inputJson: JSON.stringify(mediaDescriptor.options),
          mediaUrl,
          mediaKind,
        });

  const nodePatch: CanvasNodePatch = {
    nodeId,
    status: result.status === 'success' ? 'success' : 'running',
    errorMessage: null,
    lastRunId: run.id,
    lastCompletedAt: result.status === 'success' ? nowIso() : null,
    lastScene: mediaDescriptor.scene,
    costCredits: 0,
  };

  if (result.status === 'success' && result.outputMediaUrl) {
    const media = createGeneratedMedia(
      result.outputMediaUrl,
      nodeData.nodeType === 'image' ? 'image' : 'video'
    );
    if (nodeData.nodeType === 'image') {
      nodePatch.image = media;
      nodePatch.imageOutputs = [media];
      nodePatch.selectedImageIndex = 0;
    } else {
      nodePatch.video = media;
      nodePatch.videoHistory = [media];
      nodePatch.selectedVideoIndex = 0;
    }
  }

  await updateLocalCanvasRun({
    canvasId,
    runId: run.id,
    status: result.status === 'success' ? 'success' : 'running',
    aiTaskId: result.predictionId,
    responsePayload: {
      predictionId: result.predictionId,
      outputMediaUrl: result.outputMediaUrl,
    },
    outputAsset:
      result.status === 'success' && result.outputMediaUrl
        ? createGeneratedMedia(
            result.outputMediaUrl,
            nodeData.nodeType === 'image' ? 'image' : 'video'
          )
        : null,
    finishedAt: result.status === 'success' ? nowIso() : null,
  });

  const updatedCanvas = await applyLocalCanvasNodePatch({ canvasId, patch: nodePatch });
  if (!updatedCanvas) {
    throw new Error('canvas patch failed');
  }

  const currentRun = await findLocalCanvasRun({ canvasId, runId: run.id });
  return {
    run: currentRun || run,
    nodePatch,
    revision: updatedCanvas.revision,
  };
}

export async function queryLocalCanvasNodeRun({
  canvasId,
  runId,
  settings,
}: {
  canvasId: string;
  runId: string;
  settings: ProviderSettings;
}) {
  const run = await findLocalCanvasRun({ canvasId, runId });
  if (!run) {
    throw new Error('run not found');
  }

  if (
    run.status === 'success' ||
    run.status === 'failed' ||
    run.status === 'canceled' ||
    !run.aiTaskId
  ) {
    return {
      run,
      nodePatch: null,
      revision: null,
    };
  }

  getProviderMessage(settings, run.provider || 'cyberbara');

  const task =
    run.provider === 'metaso'
      ? await queryMetasoTask({
          apiKey: settings.metasoApiKey,
          taskId: run.aiTaskId,
        })
      : await queryCyberbaraTask({
          apiKey: settings.cyberbaraApiKey,
          baseUrl: settings.cyberbaraBaseUrl,
          taskId: run.aiTaskId,
        });

  const taskErrorMessage =
    'errorMessage' in task && typeof task.errorMessage === 'string'
      ? task.errorMessage
      : '';

  if (task.status === 'running') {
    const nextRun = await updateLocalCanvasRun({
      canvasId,
      runId,
      status: 'running',
      responsePayload: {
        predictionId: task.predictionId,
        outputMediaUrl: task.outputMediaUrl,
        ...(taskErrorMessage ? { errorMessage: taskErrorMessage } : {}),
      },
    });

    return {
      run: nextRun || run,
      nodePatch: null,
      revision: null,
    };
  }

  if (task.status === 'error' || task.status === 'canceled') {
    const completedAt = nowIso();
    const errorMessage =
      taskErrorMessage ||
      (task.status === 'canceled' ? 'Generation was canceled' : 'Generation failed');
    const nextRun = await updateLocalCanvasRun({
      canvasId,
      runId,
      status: task.status === 'canceled' ? 'canceled' : 'failed',
      errorCode: task.status === 'canceled' ? 'generation_canceled' : 'generation_failed',
      errorMessage,
      finishedAt: completedAt,
      responsePayload: {
        predictionId: task.predictionId,
        errorMessage,
      },
    });
    const nodePatch: CanvasNodePatch = {
      nodeId: run.nodeId,
      status: 'error',
      errorMessage,
      lastRunId: run.id,
      lastCompletedAt: completedAt,
      lastScene: run.scene,
      costCredits: 0,
    };
    const updatedCanvas = await applyLocalCanvasNodePatch({ canvasId, patch: nodePatch });

    return {
      run: nextRun || run,
      nodePatch,
      revision: updatedCanvas?.revision ?? null,
    };
  }

  const completedAt = nowIso();
  const media = createGeneratedMedia(
    task.outputMediaUrl,
    run.nodeType === 'image' ? 'image' : 'video'
  );
  const nextRun = await updateLocalCanvasRun({
    canvasId,
    runId,
    status: 'success',
    outputAsset: media,
    finishedAt: completedAt,
    responsePayload: {
      predictionId: task.predictionId,
      outputMediaUrl: task.outputMediaUrl,
    },
  });

  const nodePatch: CanvasNodePatch = {
    nodeId: run.nodeId,
    status: 'success',
    errorMessage: null,
    lastRunId: run.id,
    lastCompletedAt: completedAt,
    lastScene: run.scene,
    costCredits: 0,
  };

  if (run.nodeType === 'image') {
    nodePatch.image = media;
    nodePatch.imageOutputs = [media];
    nodePatch.selectedImageIndex = 0;
  } else if (run.nodeType === 'video') {
    nodePatch.video = media;
    nodePatch.videoHistory = [media];
    nodePatch.selectedVideoIndex = 0;
  }

  const updatedCanvas = await applyLocalCanvasNodePatch({ canvasId, patch: nodePatch });

  return {
    run: nextRun || run,
    nodePatch,
    revision: updatedCanvas?.revision ?? null,
  };
}
