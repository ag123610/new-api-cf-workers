export const VERSION = 'v1.0.0-cf-workers';

export const RoleGuestUser = 0;
export const RoleCommonUser = 1;
export const RoleAdminUser = 10;
export const RoleRootUser = 100;

export const UserStatusEnabled = 1;
export const UserStatusDisabled = 2;

export const TokenStatusEnabled = 1;
export const TokenStatusDisabled = 2;
export const TokenStatusExpired = 3;
export const TokenStatusExhausted = 4;

export const ChannelStatusEnabled = 1;
export const ChannelStatusManuallyDisabled = 2;
export const ChannelStatusAutoDisabled = 3;

export const SessionStatusActive = 1;
export const SessionStatusRevoked = 2;

export const LogTypeUnknown = 0;
export const LogTypeTopup = 1;
export const LogTypeConsume = 2;
export const LogTypeManage = 3;
export const LogTypeSystem = 4;
export const LogTypeError = 5;
export const LogTypeRefund = 6;
export const LogTypeLogin = 7;

export const RedemptionStatusEnabled = 1;
export const RedemptionStatusDisabled = 2;
export const RedemptionStatusUsed = 3;

export const ChannelType = {
  Unknown: 0,
  OpenAI: 1,
  Midjourney: 2,
  Azure: 3,
  Ollama: 4,
  Custom: 8,
  Anthropic: 14,
  Baidu: 15,
  Zhipu: 16,
  Ali: 17,
  OpenRouter: 20,
  Gemini: 24,
  Moonshot: 25,
  Perplexity: 27,
  Aws: 33,
  Cohere: 34,
  MiniMax: 35,
  Cloudflare: 39,
  SiliconFlow: 40,
  VertexAi: 41,
  Mistral: 42,
  DeepSeek: 43,
  VolcEngine: 45,
  Xai: 48,
  Codex: 57,
  AdvancedCustom: 58,
  NewAPI: 60,
} as const;

export const ChannelBaseURLs: Record<number, string> = {
  1: 'https://api.openai.com',
  4: 'http://localhost:11434',
  14: 'https://api.anthropic.com',
  15: 'https://aip.baidubce.com',
  16: 'https://open.bigmodel.cn',
  17: 'https://dashscope.aliyuncs.com',
  20: 'https://openrouter.ai/api',
  24: 'https://generativelanguage.googleapis.com',
  25: 'https://api.moonshot.cn',
  27: 'https://api.perplexity.ai',
  34: 'https://api.cohere.ai',
  40: 'https://api.siliconflow.cn',
  42: 'https://api.mistral.ai',
  43: 'https://api.deepseek.com',
  45: 'https://ark.cn-beijing.volces.com',
  48: 'https://api.x.ai',
};

export const REFRESH_COOKIE = 'new_api_refresh';
export const ACCESS_TOKEN_TTL = 15 * 60; // 15 minutes
export const LOGIN_SESSION_TTL = 30 * 24 * 60 * 60; // 30 days
