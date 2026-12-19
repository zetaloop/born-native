// The npm CLI loads pi-natives externally. Its virtual module would import itself.
const entry = Object.keys(require.cache).find((path) =>
  path.replaceAll("\\", "/").endsWith("/@oh-my-pi/pi-natives/native/index.js"),
);
export const { IpcConnection, PtySession, Shell, structuredPatchHunks } = entry
  ? require.cache[entry].exports
  : await import("@oh-my-pi/pi-natives");
