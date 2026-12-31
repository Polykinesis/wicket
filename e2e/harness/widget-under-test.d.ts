/** `apps/widget/src/index.ts`, by the alias `serve.ts` writes into its config. */
declare module "widget-under-test" {
  const worker: ExportedHandler;
  export default worker;
}
