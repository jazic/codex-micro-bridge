// Minimal Node declarations for `tsc` (Orca's generated tsconfig only pulls
// in the orca/* type packages). The worker runs in a real Node process, so
// node: builtins resolve at runtime exactly as written.
declare const process: { env: Record<string, string | undefined>; platform: string; pid: number }
type Buffer = any
declare const Buffer: { from(data: any, encoding?: string): any }

declare module 'node:child_process' {
  export const spawn: any
  export const execFile: any
}
declare module 'node:crypto' {
  export const createHash: (algorithm: string) => {
    update(data: any): any
    digest(encoding: string): string
  }
}
declare module 'node:fs' {
  export const existsSync: (path: string) => boolean
  export const lstatSync: (path: string) => { isFile(): boolean; isSymbolicLink(): boolean }
  export const readFileSync: (path: string, encoding: string) => string
  export const mkdirSync: (path: string, options?: { recursive?: boolean; mode?: number }) => any
  export const writeFileSync: (path: string, data: any, options?: { mode?: number }) => void
  export const renameSync: (oldPath: string, newPath: string) => void
  export const rmSync: (path: string, options?: { recursive?: boolean; force?: boolean }) => void
  export const chmodSync: (path: string, mode: number) => void
}
declare module 'node:os' {
  export const homedir: () => string
}
declare module 'node:path' {
  export const dirname: (p: string) => string
  export const join: (...parts: string[]) => string
}
declare module 'node:url' {
  export const fileURLToPath: (url: any) => string
}
