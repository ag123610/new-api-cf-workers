/**
 * Relay + video + dashboard billing — mirrors relay-router / video-router / dashboard
 */
import { Hono } from 'hono';
import type { Env, AppVariables } from '../types';
import { tokenAuth, tokenOrUserAuth } from '../middleware/token_auth';
import { userAuth } from '../middleware/auth';
import * as relay from '../relay/handler';
import * as stubs from '../controller/stubs';

export const relayRouter = new Hono<{ Bindings: Env; Variables: AppVariables }>();

// models
relayRouter.get('/v1/models', tokenAuth, (c) => relay.listModels(c));
relayRouter.get('/v1/models/:model', tokenAuth, relay.retrieveModel);
relayRouter.get('/v1beta/models', tokenAuth, (c) => relay.listModels(c));
relayRouter.get('/v1beta/openai/models', tokenAuth, (c) => relay.listModels(c));

// playground
relayRouter.post('/pg/chat/completions', userAuth, relay.playground);

// OpenAI-compatible
relayRouter.post('/v1/messages', tokenAuth, (c) => relay.relayRequest(c, 'claude'));
relayRouter.post('/v1/completions', tokenAuth, (c) => relay.relayRequest(c, 'openai'));
relayRouter.post('/v1/chat/completions', tokenAuth, (c) => relay.relayRequest(c, 'openai'));
relayRouter.post('/v1/responses', tokenAuth, (c) => relay.relayRequest(c, 'responses'));
relayRouter.post('/v1/responses/compact', tokenAuth, (c) =>
  relay.relayRequest(c, 'responses_compact')
);
relayRouter.post('/v1/alpha/search', tokenAuth, (c) => relay.relayRequest(c, 'alpha_search'));
relayRouter.post('/v1/edits', tokenAuth, (c) => relay.relayRequest(c, 'image'));
relayRouter.post('/v1/images/generations', tokenAuth, (c) => relay.relayRequest(c, 'image'));
relayRouter.post('/v1/images/edits', tokenAuth, (c) => relay.relayRequest(c, 'image'));
relayRouter.post('/v1/embeddings', tokenAuth, (c) => relay.relayRequest(c, 'embedding'));
relayRouter.post('/v1/audio/transcriptions', tokenAuth, (c) => relay.relayRequest(c, 'audio'));
relayRouter.post('/v1/audio/translations', tokenAuth, (c) => relay.relayRequest(c, 'audio'));
relayRouter.post('/v1/audio/speech', tokenAuth, (c) => relay.relayRequest(c, 'audio'));
relayRouter.post('/v1/rerank', tokenAuth, (c) => relay.relayRequest(c, 'rerank'));
relayRouter.post('/v1/engines/:model/embeddings', tokenAuth, (c) =>
  relay.relayRequest(c, 'gemini')
);
relayRouter.post('/v1/models/*', tokenAuth, (c) => relay.relayRequest(c, 'gemini'));
relayRouter.post('/v1/moderations', tokenAuth, (c) => relay.relayRequest(c, 'openai'));

// not implemented
relayRouter.post('/v1/images/variations', tokenAuth, relay.relayNotImplemented);
relayRouter.get('/v1/files', tokenAuth, relay.relayNotImplemented);
relayRouter.post('/v1/files', tokenAuth, relay.relayNotImplemented);
relayRouter.delete('/v1/files/:id', tokenAuth, relay.relayNotImplemented);
relayRouter.get('/v1/files/:id', tokenAuth, relay.relayNotImplemented);
relayRouter.get('/v1/files/:id/content', tokenAuth, relay.relayNotImplemented);
relayRouter.post('/v1/fine-tunes', tokenAuth, relay.relayNotImplemented);
relayRouter.get('/v1/fine-tunes', tokenAuth, relay.relayNotImplemented);
relayRouter.get('/v1/fine-tunes/:id', tokenAuth, relay.relayNotImplemented);
relayRouter.post('/v1/fine-tunes/:id/cancel', tokenAuth, relay.relayNotImplemented);
relayRouter.get('/v1/fine-tunes/:id/events', tokenAuth, relay.relayNotImplemented);
relayRouter.delete('/v1/models/:model', tokenAuth, relay.relayNotImplemented);

// gemini v1beta
relayRouter.post('/v1beta/models/*', tokenAuth, (c) => relay.relayRequest(c, 'gemini'));

// Midjourney
const mjHandlers = (app: typeof relayRouter, prefix: string) => {
  app.get(`${prefix}/image/:id`, relay.relayMidjourneyImage);
  app.post(`${prefix}/submit/action`, tokenAuth, relay.relayMidjourney);
  app.post(`${prefix}/submit/shorten`, tokenAuth, relay.relayMidjourney);
  app.post(`${prefix}/submit/modal`, tokenAuth, relay.relayMidjourney);
  app.post(`${prefix}/submit/imagine`, tokenAuth, relay.relayMidjourney);
  app.post(`${prefix}/submit/change`, tokenAuth, relay.relayMidjourney);
  app.post(`${prefix}/submit/simple-change`, tokenAuth, relay.relayMidjourney);
  app.post(`${prefix}/submit/describe`, tokenAuth, relay.relayMidjourney);
  app.post(`${prefix}/submit/blend`, tokenAuth, relay.relayMidjourney);
  app.post(`${prefix}/submit/edits`, tokenAuth, relay.relayMidjourney);
  app.post(`${prefix}/submit/video`, tokenAuth, relay.relayMidjourney);
  app.get(`${prefix}/task/:id/fetch`, tokenAuth, relay.relayMidjourney);
  app.get(`${prefix}/task/:id/image-seed`, tokenAuth, relay.relayMidjourney);
  app.post(`${prefix}/task/list-by-condition`, tokenAuth, relay.relayMidjourney);
  app.post(`${prefix}/insight-face/swap`, tokenAuth, relay.relayMidjourney);
  app.post(`${prefix}/submit/upload-discord-images`, tokenAuth, relay.relayMidjourney);
};
mjHandlers(relayRouter, '/mj');
mjHandlers(relayRouter, '/:mode/mj');

// Suno
relayRouter.post('/suno/submit/:action', tokenAuth, relay.relayTask);
relayRouter.post('/suno/fetch', tokenAuth, relay.relayTaskFetch);
relayRouter.get('/suno/fetch/:id', tokenAuth, relay.relayTaskFetch);

// Video
relayRouter.get('/v1/videos/:task_id/content', tokenOrUserAuth, relay.videoProxy);
relayRouter.post('/v1/video/generations', tokenAuth, relay.relayTask);
relayRouter.get('/v1/video/generations/:task_id', tokenAuth, relay.relayTaskFetch);
relayRouter.post('/v1/videos/:video_id/remix', tokenAuth, relay.relayTask);
relayRouter.post('/v1/videos', tokenAuth, relay.relayTask);
relayRouter.get('/v1/videos/:task_id', tokenAuth, relay.relayTaskFetch);

// Kling
relayRouter.post('/kling/v1/videos/text2video', tokenAuth, relay.relayTask);
relayRouter.post('/kling/v1/videos/image2video', tokenAuth, relay.relayTask);
relayRouter.get('/kling/v1/videos/text2video/:task_id', tokenAuth, relay.relayTaskFetch);
relayRouter.get('/kling/v1/videos/image2video/:task_id', tokenAuth, relay.relayTaskFetch);

// Jimeng
relayRouter.post('/jimeng/', tokenAuth, relay.relayTask);

// Dashboard billing
relayRouter.get('/dashboard/billing/subscription', tokenAuth, stubs.getSubscription);
relayRouter.get('/v1/dashboard/billing/subscription', tokenAuth, stubs.getSubscription);
relayRouter.get('/dashboard/billing/usage', tokenAuth, stubs.getUsage);
relayRouter.get('/v1/dashboard/billing/usage', tokenAuth, stubs.getUsage);
