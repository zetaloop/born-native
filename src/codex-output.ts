// Unified Exec puts process status in a header above arbitrary command output.
export function commandOutput(raw: string) {
  const header =
    /^(?:Chunk ID: [^\r\n]*\r?\n)?Wall time: [^\r\n]*\r?\nProcess (?:exited with code (-?\d+)|running with session ID (\d+))\r?\n(?:Original token count: \d+\r?\n)?(?:Final output|Output):(?:\r?\n|$)/.exec(
      raw,
    );
  if (!header) return;
  return {
    exitCode: header[1] === undefined ? undefined : Number(header[1]),
    sessionId: header[2],
    output: raw.slice(header[0].length),
  };
}
