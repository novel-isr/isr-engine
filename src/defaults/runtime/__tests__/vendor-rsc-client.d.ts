// Only the edge decoder used by the stream lifecycle test is imported from this untyped entry.
declare module '@vitejs/plugin-rsc/vendor/react-server-dom/client.edge' {
  export function createFromFetch(
    response: Promise<Response>,
    options: {
      serverConsumerManifest: {
        moduleMap: Record<string, unknown>;
        serverModuleMap: Record<string, unknown>;
        moduleLoading: null;
      };
    }
  ): PromiseLike<unknown>;
}
