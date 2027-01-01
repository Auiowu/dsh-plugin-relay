declare module '@deepseek-ai/schemastery' {
  interface Schema<T = any> {
    default(value: unknown): Schema<T>
    description(text: string): Schema<T>
    min(value: number): Schema<T>
    max(value: number): Schema<T>
    natural(): Schema<T>
    required(): Schema<T>
    volatile(): Schema<T>
    (input: unknown): T
  }
  const z: {
    object(shape: Record<string, unknown>): Schema<any>
    string(): Schema<string>
    natural(): Schema<number>
    number(): Schema<number>
    boolean(): Schema<boolean>
    never(): Schema<never>
  }
  export default z
}
