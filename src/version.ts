import packageInfo from '../package.json' with { type: 'json' };

export const OPENAPI_MCP_VERSION: string = packageInfo.version;
