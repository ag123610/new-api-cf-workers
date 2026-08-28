/**
 * Full /api surface — mirrors new-api/router/api-router.go + channel + authz
 */
import { Hono } from 'hono';
import type { Env, AppVariables } from '../types';
import { userAuth, adminAuth, rootAuth, tryUserAuth } from '../middleware/auth';
import { tokenAuthReadOnly } from '../middleware/token_auth';
import * as setup from '../controller/setup';
import * as misc from '../controller/misc';
import * as user from '../controller/user';
import * as authSession from '../controller/auth_session';
import * as token from '../controller/token';
import * as channel from '../controller/channel';
import * as option from '../controller/option';
import * as log from '../controller/log';
import * as usedata from '../controller/usedata';
import * as redemption from '../controller/redemption';
import * as phone from '../controller/phone';
import * as stubs from '../controller/stubs';

export const apiRouter = new Hono<{ Bindings: Env; Variables: AppVariables }>();

// ---- public ----
apiRouter.get('/setup', setup.getSetup);
apiRouter.post('/setup', setup.postSetup);
apiRouter.get('/status', misc.getStatus);
apiRouter.get('/uptime/status', misc.getUptimeKumaStatus);
apiRouter.get('/models', userAuth, user.dashboardListModels);
apiRouter.get('/status/test', adminAuth, misc.testStatus);
apiRouter.get('/notice', misc.getNotice);
apiRouter.get('/user-agreement', misc.getUserAgreement);
apiRouter.get('/privacy-policy', misc.getPrivacyPolicy);
apiRouter.get('/about', misc.getAbout);
apiRouter.get('/home_page_content', misc.getHomePageContent);
apiRouter.get('/perf-metrics/summary', misc.getPerfMetricsSummary);
apiRouter.get('/perf-metrics', misc.getPerfMetrics);
// Model plaza / rankings / ratios: single-tenant deployment, so there is no
// reason to show an unauthenticated visitor which models are wired up. Behind
// userAuth these return 401 to a scanner instead of the model inventory.
apiRouter.get('/pricing', userAuth, misc.getPricing);
apiRouter.get('/rankings', userAuth, misc.getRankings);
apiRouter.get('/ratio_config', userAuth, misc.getRatioConfig);
apiRouter.get('/verification', misc.sendEmailVerification);
apiRouter.get('/reset_password', misc.sendPasswordResetEmail);
apiRouter.post('/user/reset', misc.resetPassword);
apiRouter.post('/verify', userAuth, misc.universalVerify);

// OAuth
apiRouter.post('/oauth/state', tryUserAuth, stubs.generateOAuthCode);
apiRouter.post('/oauth/email/bind', userAuth, stubs.emailBind);
apiRouter.get('/oauth/wechat', stubs.weChatAuth);
apiRouter.post('/oauth/wechat/bind', userAuth, stubs.weChatBind);
apiRouter.get('/oauth/telegram/login', stubs.telegramLogin);
apiRouter.post('/oauth/telegram/bind/start', userAuth, stubs.telegramBindStart);
apiRouter.get('/oauth/telegram/bind/:flow_token', stubs.telegramBind);
apiRouter.get('/oauth/:provider', tryUserAuth, stubs.handleOAuth);

// Payment webhooks
apiRouter.post('/stripe/webhook', stubs.stripeWebhook);
apiRouter.post('/creem/webhook', stubs.creemWebhook);
apiRouter.post('/waffo/webhook', stubs.waffoWebhook);
apiRouter.post('/waffo-pancake/webhook/:env', stubs.waffoPancakeWebhook);

// ---- user auth ----
apiRouter.post('/user/auth/refresh', authSession.refreshAuth);
apiRouter.post('/user/auth/logout', authSession.authLogout);
apiRouter.post('/user/register', user.register);
apiRouter.post('/user/login', user.login);
apiRouter.post('/user/login/2fa', stubs.verify2FALogin);
apiRouter.post('/user/passkey/login/begin', stubs.passkeyLoginBegin);
apiRouter.post('/user/passkey/login/finish', stubs.passkeyLoginFinish);
apiRouter.post('/user/epay/notify', stubs.epayNotify);
apiRouter.get('/user/epay/notify', stubs.epayNotify);
apiRouter.get('/user/groups', userAuth, user.getUserGroups);

// self
apiRouter.get('/user/sessions', userAuth, authSession.getLoginSessions);
apiRouter.delete('/user/sessions/:sid', userAuth, authSession.deleteLoginSession);
apiRouter.post('/user/sessions/revoke-others', userAuth, authSession.revokeOtherLoginSessions);
apiRouter.get('/user/self/groups', userAuth, user.getUserGroups);
apiRouter.get('/user/self', userAuth, user.getSelf);
apiRouter.get('/user/models', userAuth, user.getUserModels);
apiRouter.put('/user/self', userAuth, user.updateSelf);
apiRouter.delete('/user/self', userAuth, user.deleteSelf);
apiRouter.get('/user/token', userAuth, user.generateAccessToken);
apiRouter.get('/user/passkey', userAuth, stubs.passkeyStatus);
apiRouter.post('/user/passkey/register/begin', userAuth, stubs.passkeyRegisterBegin);
apiRouter.post('/user/passkey/register/finish', userAuth, stubs.passkeyRegisterFinish);
apiRouter.post('/user/passkey/verify/begin', userAuth, stubs.passkeyVerifyBegin);
apiRouter.post('/user/passkey/verify/finish', userAuth, stubs.passkeyVerifyFinish);
apiRouter.delete('/user/passkey', userAuth, stubs.passkeyDelete);
apiRouter.get('/user/aff', userAuth, user.getAffCode);
apiRouter.get('/user/topup/info', userAuth, stubs.getTopUpInfo);
apiRouter.get('/user/topup/self', userAuth, stubs.getUserTopUps);
apiRouter.post('/user/topup', userAuth, stubs.topUp);
apiRouter.post('/user/pay', userAuth, stubs.requestEpay);
apiRouter.post('/user/amount', userAuth, stubs.requestAmount);
apiRouter.post('/user/stripe/pay', userAuth, stubs.requestStripePay);
apiRouter.post('/user/stripe/amount', userAuth, stubs.requestStripeAmount);
apiRouter.post('/user/creem/pay', userAuth, stubs.requestCreemPay);
apiRouter.post('/user/waffo/amount', userAuth, stubs.requestWaffoAmount);
apiRouter.post('/user/waffo/pay', userAuth, stubs.requestWaffoPay);
apiRouter.post('/user/waffo-pancake/amount', userAuth, stubs.requestWaffoPancakeAmount);
apiRouter.post('/user/waffo-pancake/pay', userAuth, stubs.requestWaffoPancakePay);
apiRouter.post('/user/aff_transfer', userAuth, user.transferAffQuota);
apiRouter.put('/user/setting', userAuth, user.updateUserSetting);
// GET counterparts the dashboard calls. Without these, Hono matched them
// against `GET /user/:id` further down, so `id` became the literal string
// ("setting", "logout", "recharge-links") → NaN → "用户不存在". That is what made
// the wallet and profile pages pop a "user does not exist" toast on open.
apiRouter.get('/user/setting', userAuth, user.getUserSetting);
apiRouter.get('/user/logout', userAuth, authSession.authLogout);
apiRouter.get('/user/recharge-links', userAuth, stubs.getUserRechargeLinks);
// Recharge-link admin CRUD (Payment Gateway → Recharge Links).
apiRouter.get('/recharge-link/', adminAuth, stubs.listRechargeLinks);
apiRouter.post('/recharge-link/batch', adminAuth, stubs.saveRechargeLinksBatch);
apiRouter.delete('/recharge-link/:id', adminAuth, stubs.deleteRechargeLink);
// phone bind (sms2)
apiRouter.get('/phone/status', userAuth, phone.phoneStatus);
apiRouter.post('/phone/send-code', userAuth, phone.sendPhoneCode);
apiRouter.post('/phone/bind', userAuth, phone.bindPhone);
apiRouter.get('/user/2fa/status', userAuth, stubs.get2FAStatus);
apiRouter.post('/user/2fa/setup', userAuth, stubs.setup2FA);
apiRouter.post('/user/2fa/enable', userAuth, stubs.enable2FA);
apiRouter.post('/user/2fa/disable', userAuth, stubs.disable2FA);
apiRouter.post('/user/2fa/backup_codes', userAuth, stubs.regenerateBackupCodes);
apiRouter.get('/user/checkin', userAuth, stubs.getCheckinStatus);
apiRouter.post('/user/checkin', userAuth, stubs.doCheckin);
apiRouter.get('/user/oauth/bindings', userAuth, stubs.getUserOAuthBindings);
apiRouter.delete('/user/oauth/bindings/:provider_id', userAuth, stubs.unbindCustomOAuth);

// admin user — static paths BEFORE /:id
// Alias without trailing slash (some clients omit it; Gin is lenient)
apiRouter.get('/user', adminAuth, user.getAllUsers);
apiRouter.get('/user/', adminAuth, user.getAllUsers);
apiRouter.get('/user/topup', adminAuth, stubs.getAllTopUps);
apiRouter.post('/user/topup/complete', adminAuth, stubs.adminCompleteTopUp);
apiRouter.get('/user/search', adminAuth, user.searchUsers);
apiRouter.get('/user/2fa/stats', adminAuth, stubs.admin2FAStats);
apiRouter.post('/user/', adminAuth, user.createUser);
apiRouter.post('/user/manage', adminAuth, user.manageUser);
apiRouter.put('/user/', adminAuth, user.updateUser);
apiRouter.get('/user/:id/oauth/bindings', adminAuth, stubs.getUserOAuthBindingsByAdmin);
apiRouter.delete('/user/:id/oauth/bindings/:provider_id', adminAuth, stubs.unbindCustomOAuthByAdmin);
apiRouter.delete('/user/:id/bindings/:binding_type', adminAuth, stubs.adminClearUserBinding);
apiRouter.delete('/user/:id/reset_passkey', adminAuth, stubs.adminResetPasskey);
apiRouter.delete('/user/:id/2fa', adminAuth, stubs.adminDisable2FA);
apiRouter.get('/user/:id', adminAuth, user.getUser);
apiRouter.delete('/user/:id', adminAuth, user.deleteUser);
// The dashboard sends DELETE /api/user/<id>/ with a trailing slash. Hono treats
// that as a distinct path, so the request 404'd ("Not Found: /api/user/3/") and
// deleting a user was impossible from the UI. Same for tokens and redemptions
// below — see .tmp route audit / scripts note in api.ts header.
apiRouter.delete('/user/:id/', adminAuth, user.deleteUser);

// subscription
apiRouter.get('/subscription/plans', userAuth, stubs.getSubscriptionPlans);
apiRouter.get('/subscription/self', userAuth, stubs.getSubscriptionSelf);
apiRouter.put('/subscription/self/preference', userAuth, stubs.updateSubscriptionPreference);
apiRouter.post('/subscription/balance/pay', userAuth, stubs.subscriptionRequestBalancePay);
apiRouter.post('/subscription/epay/pay', userAuth, stubs.subscriptionRequestEpay);
apiRouter.post('/subscription/stripe/pay', userAuth, stubs.subscriptionRequestStripePay);
apiRouter.post('/subscription/creem/pay', userAuth, stubs.subscriptionRequestCreemPay);
apiRouter.post('/subscription/waffo-pancake/pay', userAuth, stubs.subscriptionRequestWaffoPancakePay);
apiRouter.get('/subscription/admin/plans', adminAuth, stubs.adminListSubscriptionPlans);
apiRouter.get('/subscription/admin/plans/', adminAuth, stubs.adminListSubscriptionPlans);
apiRouter.post('/subscription/admin/plans', adminAuth, stubs.adminCreateSubscriptionPlan);
apiRouter.post('/subscription/admin/plans/', adminAuth, stubs.adminCreateSubscriptionPlan);
apiRouter.put('/subscription/admin/plans/:id', adminAuth, stubs.adminUpdateSubscriptionPlan);
apiRouter.patch('/subscription/admin/plans/:id', adminAuth, stubs.adminUpdateSubscriptionPlanStatus);
apiRouter.post('/subscription/admin/bind', adminAuth, stubs.adminBindSubscription);
apiRouter.post('/subscription/admin/plans/:id/subscriptions/reset', adminAuth, stubs.adminResetPlanSubscriptions);
apiRouter.get('/subscription/admin/users/:id/subscriptions', adminAuth, stubs.adminListUserSubscriptions);
apiRouter.post('/subscription/admin/users/:id/subscriptions', adminAuth, stubs.adminCreateUserSubscription);
apiRouter.post('/subscription/admin/users/:id/subscriptions/reset', adminAuth, stubs.adminResetUserSubscriptionsByPlan);
apiRouter.post('/subscription/admin/user_subscriptions/:id/invalidate', adminAuth, stubs.adminInvalidateUserSubscription);
apiRouter.delete('/subscription/admin/user_subscriptions/:id', adminAuth, stubs.adminDeleteUserSubscription);
apiRouter.post('/subscription/epay/notify', stubs.subscriptionEpayNotify);
apiRouter.get('/subscription/epay/notify', stubs.subscriptionEpayNotify);
apiRouter.get('/subscription/epay/return', stubs.subscriptionEpayReturn);
apiRouter.post('/subscription/epay/return', stubs.subscriptionEpayReturn);

// option (root)
apiRouter.get('/option', rootAuth, option.getOptions);
apiRouter.get('/option/', rootAuth, option.getOptions);
apiRouter.put('/option', rootAuth, option.updateOption);
apiRouter.put('/option/', rootAuth, option.updateOption);
apiRouter.post('/option/payment_compliance', rootAuth, option.confirmPaymentCompliance);
apiRouter.get('/option/channel_affinity_cache', rootAuth, option.getChannelAffinityCacheStats);
apiRouter.delete('/option/channel_affinity_cache', rootAuth, option.clearChannelAffinityCache);
apiRouter.post('/option/rest_model_ratio', rootAuth, option.resetModelRatio);
apiRouter.get('/option/waffo-pancake/catalog', rootAuth, option.listWaffoPancakeCatalog);
apiRouter.post('/option/waffo-pancake/pair', rootAuth, option.createWaffoPancakePair);
apiRouter.post('/option/waffo-pancake/save', rootAuth, option.saveWaffoPancake);
apiRouter.post('/option/waffo-pancake/subscription-product', rootAuth, option.createWaffoPancakeSubscriptionProduct);
apiRouter.get('/option/waffo-pancake/subscription-product-options', rootAuth, option.listWaffoPancakeSubscriptionProductOptions);

// custom oauth
apiRouter.post('/custom-oauth-provider/discovery', rootAuth, stubs.fetchCustomOAuthDiscovery);
apiRouter.get('/custom-oauth-provider/', rootAuth, stubs.getCustomOAuthProviders);
apiRouter.get('/custom-oauth-provider/:id', rootAuth, stubs.getCustomOAuthProvider);
apiRouter.post('/custom-oauth-provider/', rootAuth, stubs.createCustomOAuthProvider);
apiRouter.put('/custom-oauth-provider/:id', rootAuth, stubs.updateCustomOAuthProvider);
apiRouter.delete('/custom-oauth-provider/:id', rootAuth, stubs.deleteCustomOAuthProvider);

// performance
apiRouter.get('/performance/stats', rootAuth, stubs.getPerformanceStats);
apiRouter.delete('/performance/disk_cache', rootAuth, stubs.clearDiskCache);
apiRouter.post('/performance/reset_stats', rootAuth, stubs.resetPerformanceStats);
apiRouter.post('/performance/gc', rootAuth, stubs.forceGC);
apiRouter.get('/performance/logs', rootAuth, stubs.getLogFiles);
apiRouter.delete('/performance/logs', rootAuth, stubs.cleanupLogFiles);

// ratio sync
apiRouter.get('/ratio_sync/channels', rootAuth, stubs.getSyncableChannels);
apiRouter.post('/ratio_sync/fetch', rootAuth, stubs.fetchUpstreamRatios);

// channel (admin) — full surface from channel-router.go
// Frontend uses /api/channel (no trailing slash) for list/create/update
apiRouter.post('/channel/:id/key', rootAuth, channel.getChannelKey);
apiRouter.get('/channel', adminAuth, channel.getAllChannels);
apiRouter.get('/channel/', adminAuth, channel.getAllChannels);
apiRouter.get('/channel/search', adminAuth, channel.searchChannels);
apiRouter.get('/channel/models', adminAuth, channel.channelListModels);
apiRouter.get('/channel/models_enabled', adminAuth, channel.enabledListModels);
apiRouter.get('/channel/ops', adminAuth, channel.getChannelOps);
apiRouter.get('/channel/test', adminAuth, channel.testAllChannels);
apiRouter.get('/channel/test/:id', adminAuth, channel.testChannel);
apiRouter.get('/channel/update_balance', adminAuth, channel.updateAllChannelsBalance);
apiRouter.get('/channel/update_balance/:id', adminAuth, channel.updateChannelBalance);
apiRouter.get('/channel/fetch_models/:id', adminAuth, channel.fetchUpstreamModels);
apiRouter.get('/channel/tag/models', adminAuth, channel.getTagModels);
apiRouter.get('/channel/:id/codex/usage', adminAuth, channel.getCodexChannelUsage);
apiRouter.get('/channel/:id/codex/usage/reset-credits', adminAuth, channel.getCodexChannelRateLimitResetCredits);
apiRouter.get('/channel/ollama/version/:id', adminAuth, channel.ollamaVersion);
apiRouter.get('/channel/:id', adminAuth, channel.getChannel);
apiRouter.post('/channel', adminAuth, channel.addChannel);
apiRouter.post('/channel/', adminAuth, channel.addChannel);
apiRouter.put('/channel', adminAuth, channel.updateChannel);
apiRouter.put('/channel/', adminAuth, channel.updateChannel);
apiRouter.post('/channel/status/batch', adminAuth, channel.batchUpdateChannelStatus);
apiRouter.post('/channel/:id/status', adminAuth, channel.updateChannelStatus);
apiRouter.delete('/channel/disabled', adminAuth, channel.deleteDisabledChannel);
apiRouter.post('/channel/tag/disabled', adminAuth, channel.disableTagChannels);
apiRouter.post('/channel/tag/enabled', adminAuth, channel.enableTagChannels);
apiRouter.put('/channel/tag', adminAuth, channel.editTagChannels);
apiRouter.delete('/channel/:id', adminAuth, channel.deleteChannel);
apiRouter.post('/channel/batch', adminAuth, channel.deleteChannelBatch);
apiRouter.post('/channel/fix', adminAuth, channel.fixChannelsAbilities);
apiRouter.post('/channel/fetch_models', adminAuth, channel.fetchModels);
apiRouter.post('/channel/:id/codex/refresh', adminAuth, channel.refreshCodexChannelCredential);
apiRouter.post('/channel/:id/codex/usage/reset', adminAuth, channel.resetCodexChannelUsage);
apiRouter.post('/channel/ollama/pull', adminAuth, channel.ollamaPullModel);
apiRouter.post('/channel/ollama/pull/stream', adminAuth, channel.ollamaPullModelStream);
apiRouter.delete('/channel/ollama/delete', adminAuth, channel.ollamaDeleteModel);
apiRouter.post('/channel/batch/tag', adminAuth, channel.batchSetChannelTag);
apiRouter.post('/channel/copy/:id', adminAuth, channel.copyChannel);
apiRouter.post('/channel/multi_key/manage', adminAuth, channel.manageMultiKeys);
apiRouter.post('/channel/upstream_updates/apply', adminAuth, channel.applyChannelUpstreamModelUpdates);
apiRouter.post('/channel/upstream_updates/apply_all', adminAuth, channel.applyAllChannelUpstreamModelUpdates);
apiRouter.post('/channel/upstream_updates/detect', adminAuth, channel.detectChannelUpstreamModelUpdates);
apiRouter.post('/channel/upstream_updates/detect_all', adminAuth, channel.detectAllChannelUpstreamModelUpdates);

// authz
apiRouter.get('/authz/catalog', adminAuth, misc.getPermissionCatalog);

// token
apiRouter.get('/token', userAuth, token.getAllTokens);
apiRouter.get('/token/', userAuth, token.getAllTokens);
apiRouter.get('/token/search', userAuth, token.searchTokens);
apiRouter.get('/token/auto-groups', userAuth, token.getTokenAutoGroups);
apiRouter.get('/token/:id', userAuth, token.getToken);
apiRouter.post('/token/:id/key', userAuth, token.getTokenKey);
apiRouter.post('/token', userAuth, token.addToken);
apiRouter.post('/token/', userAuth, token.addToken);
apiRouter.put('/token', userAuth, token.updateToken);
apiRouter.put('/token/', userAuth, token.updateToken);
apiRouter.delete('/token/:id', userAuth, token.deleteToken);
apiRouter.delete('/token/:id/', userAuth, token.deleteToken);
apiRouter.post('/token/batch', userAuth, token.deleteTokenBatch);
apiRouter.post('/token/batch/keys', userAuth, token.getTokenKeysBatch);

// usage
apiRouter.get('/usage/token/', tokenAuthReadOnly, token.getTokenUsage);

// redemption
apiRouter.get('/redemption', adminAuth, redemption.getAllRedemptions);
apiRouter.get('/redemption/', adminAuth, redemption.getAllRedemptions);
apiRouter.get('/redemption/search', adminAuth, redemption.searchRedemptions);
apiRouter.get('/redemption/:id', adminAuth, redemption.getRedemption);
apiRouter.post('/redemption', adminAuth, redemption.addRedemption);
apiRouter.post('/redemption/', adminAuth, redemption.addRedemption);
apiRouter.put('/redemption', adminAuth, redemption.updateRedemption);
apiRouter.put('/redemption/', adminAuth, redemption.updateRedemption);
apiRouter.delete('/redemption/invalid', adminAuth, redemption.deleteInvalidRedemption);
apiRouter.delete('/redemption/:id', adminAuth, redemption.deleteRedemption);
apiRouter.delete('/redemption/:id/', adminAuth, redemption.deleteRedemption);

// log — frontend admin path is /api/log (no trailing slash)
apiRouter.get('/log', adminAuth, log.getAllLogs);
apiRouter.get('/log/', adminAuth, log.getAllLogs);
apiRouter.get('/log/stat', adminAuth, log.getLogsStat);
apiRouter.get('/log/self/stat', userAuth, log.getLogsSelfStat);
apiRouter.get('/log/channel_affinity_usage_cache', adminAuth, log.getChannelAffinityUsageCacheStats);
apiRouter.get('/log/search', adminAuth, log.searchAllLogs);
apiRouter.get('/log/self', userAuth, log.getUserLogs);
apiRouter.get('/log/self/search', userAuth, log.searchUserLogs);
apiRouter.get('/log/token', tokenAuthReadOnly, log.getLogByKey);

// system task / info
apiRouter.post('/system-task/log-cleanup', rootAuth, stubs.createLogCleanupSystemTask);
apiRouter.get('/system-task/list', rootAuth, stubs.listSystemTasks);
apiRouter.get('/system-task/current', rootAuth, stubs.getCurrentSystemTask);
apiRouter.get('/system-task/:task_id', rootAuth, stubs.getSystemTask);
apiRouter.get('/system-info/instances', rootAuth, stubs.listSystemInstances);
apiRouter.delete('/system-info/stale-instances', rootAuth, stubs.deleteStaleSystemInstances);
apiRouter.delete('/system-info/instances/:node_name', rootAuth, stubs.deleteStaleSystemInstance);

// data — the dashboard's charts, aggregated from `logs` (see model/usedata.ts)
apiRouter.get('/data', adminAuth, usedata.getAllQuotaDates);
apiRouter.get('/data/', adminAuth, usedata.getAllQuotaDates);
apiRouter.get('/data/users', adminAuth, usedata.getQuotaDatesByUser);
apiRouter.get('/data/self', userAuth, usedata.getUserQuotaDates);
apiRouter.get('/data/flow', adminAuth, usedata.getAllFlowQuotaDates);
apiRouter.get('/data/flow/self', userAuth, usedata.getUserFlowQuotaDates);

// group / prefill — frontend often omits trailing slash
apiRouter.get('/group', adminAuth, stubs.getGroups);
apiRouter.get('/group/', adminAuth, stubs.getGroups);
apiRouter.get('/prefill_group', adminAuth, stubs.getPrefillGroups);
apiRouter.get('/prefill_group/', adminAuth, stubs.getPrefillGroups);
apiRouter.post('/prefill_group', adminAuth, stubs.createPrefillGroup);
apiRouter.post('/prefill_group/', adminAuth, stubs.createPrefillGroup);
apiRouter.put('/prefill_group', adminAuth, stubs.updatePrefillGroup);
apiRouter.put('/prefill_group/', adminAuth, stubs.updatePrefillGroup);
apiRouter.delete('/prefill_group/:id', adminAuth, stubs.deletePrefillGroup);

// mj / task admin views — frontend uses /api/mj and /api/task (admin) or .../self
apiRouter.get('/mj/self', userAuth, stubs.getUserMidjourney);
apiRouter.get('/mj/self/', userAuth, stubs.getUserMidjourney);
apiRouter.get('/mj', adminAuth, stubs.getAllMidjourney);
apiRouter.get('/mj/', adminAuth, stubs.getAllMidjourney);
apiRouter.get('/task/self', userAuth, stubs.getUserTask);
apiRouter.get('/task/self/', userAuth, stubs.getUserTask);
apiRouter.get('/task', adminAuth, stubs.getAllTask);
apiRouter.get('/task/', adminAuth, stubs.getAllTask);

// vendors
apiRouter.get('/vendors', adminAuth, stubs.getAllVendors);
apiRouter.get('/vendors/', adminAuth, stubs.getAllVendors);
apiRouter.get('/vendors/search', adminAuth, stubs.searchVendors);
apiRouter.get('/vendors/:id', adminAuth, stubs.getVendorMeta);
apiRouter.post('/vendors', adminAuth, stubs.createVendorMeta);
apiRouter.post('/vendors/', adminAuth, stubs.createVendorMeta);
apiRouter.put('/vendors', adminAuth, stubs.updateVendorMeta);
apiRouter.put('/vendors/', adminAuth, stubs.updateVendorMeta);
apiRouter.delete('/vendors/:id', adminAuth, stubs.deleteVendorMeta);

// models meta
// NOTE: GET /models (no slash) is dashboardListModels above; admin meta is /models/
apiRouter.get('/models/sync_upstream/preview', adminAuth, stubs.syncUpstreamPreview);
apiRouter.post('/models/sync_upstream', adminAuth, stubs.syncUpstreamModels);
apiRouter.get('/models/missing', adminAuth, stubs.getMissingModels);
apiRouter.get('/models/', adminAuth, stubs.getAllModelsMeta);
apiRouter.get('/models/search', adminAuth, stubs.searchModelsMeta);
apiRouter.get('/models/:id', adminAuth, stubs.getModelMeta);
apiRouter.post('/models', adminAuth, stubs.createModelMeta);
apiRouter.post('/models/', adminAuth, stubs.createModelMeta);
apiRouter.put('/models', adminAuth, stubs.updateModelMeta);
apiRouter.put('/models/', adminAuth, stubs.updateModelMeta);
apiRouter.delete('/models/:id', adminAuth, stubs.deleteModelMeta);

// deployments
apiRouter.get('/deployments/settings', adminAuth, stubs.getModelDeploymentSettings);
apiRouter.post('/deployments/settings/test-connection', adminAuth, stubs.testIoNetConnection);
apiRouter.get('/deployments', adminAuth, stubs.getAllDeployments);
apiRouter.get('/deployments/', adminAuth, stubs.getAllDeployments);
apiRouter.get('/deployments/search', adminAuth, stubs.searchDeployments);
apiRouter.post('/deployments/test-connection', adminAuth, stubs.testIoNetConnection);
apiRouter.get('/deployments/hardware-types', adminAuth, stubs.getHardwareTypes);
apiRouter.get('/deployments/locations', adminAuth, stubs.getLocations);
apiRouter.get('/deployments/available-replicas', adminAuth, stubs.getAvailableReplicas);
apiRouter.post('/deployments/price-estimation', adminAuth, stubs.getPriceEstimation);
apiRouter.get('/deployments/check-name', adminAuth, stubs.checkClusterNameAvailability);
apiRouter.post('/deployments', adminAuth, stubs.createDeployment);
apiRouter.post('/deployments/', adminAuth, stubs.createDeployment);
apiRouter.get('/deployments/:id', adminAuth, stubs.getDeployment);
apiRouter.get('/deployments/:id/logs', adminAuth, stubs.getDeploymentLogs);
apiRouter.get('/deployments/:id/containers', adminAuth, stubs.listDeploymentContainers);
apiRouter.get('/deployments/:id/containers/:container_id', adminAuth, stubs.getContainerDetails);
apiRouter.put('/deployments/:id', adminAuth, stubs.updateDeployment);
apiRouter.put('/deployments/:id/name', adminAuth, stubs.updateDeploymentName);
apiRouter.post('/deployments/:id/extend', adminAuth, stubs.extendDeployment);
apiRouter.delete('/deployments/:id', adminAuth, stubs.deleteDeployment);
