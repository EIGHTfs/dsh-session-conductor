// DSH 宿主注入的运行时模块类型声明。
//
// 这些包由 DSH 宿主在运行时提供，不装在本项目 node_modules 里；
// 声明在此是为了让 `tsc --noEmit --allowJs --checkJs` 能检查我们的 JS 代码，
// 不写任何本机路径，换机器/换安装位置都成立。

declare module '@deepseek-ai/dsh-llm' {
  export function createUserMessage(options: any): any;
  export class BlockAssembler {
    constructor(...args: any[]);
    [key: string]: any;
  }
}

declare module '@deepseek-ai/dsh-tools' {
  export function defineTool(options: {
    name: string;
    description: string;
    parameters: Record<string, any>;
    output: { schema?: any; render(args: any, value: any): any; [key: string]: any };
    execute: (args: any, exec?: any) => any;
    [key: string]: any;
  }): any;
}

declare module '@deepseek-ai/dsh-session-title' {
  export function normalizeSessionTitle(title: string, maxBytes?: number): string;
  export function fallbackSessionTitle(...args: any[]): string;
  export function foldSessionTitle(...args: any[]): string;
}

declare module '@deepseek-ai/dsh-storage-domain' {
  export function defineDomain(...args: any[]): any;
}

declare module '@deepseek-ai/dsh-session' {
  export const SessionSeq: any;
  export function decodeStorageRecord(...args: any[]): any;
  export function packChunkRuns(...args: any[]): any;
  export const titleProjectionDefinition: any;
  export function foldSurface(...args: any[]): any;
  export function isSurfaceEvent(...args: any[]): any;
  export function deriveEventMessage(...args: any[]): any;
}

declare module '@deepseek-ai/dsh-commands/brand' {
  export const brand: any;
}

declare module '@deepseek-ai/schemastery' {
  const Schema: any;
  export default Schema;
  export = Schema;
}

declare module 'zod' {
  export const z: any;
}
