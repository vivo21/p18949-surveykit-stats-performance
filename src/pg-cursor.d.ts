declare module "pg-cursor" {
  export default class Cursor {
    constructor(text: string, values?: unknown[], config?: { rowMode?: "array" });
    read(count: number): Promise<any[]>;
    close(): Promise<void>;
  }
}
