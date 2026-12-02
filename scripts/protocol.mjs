import { execFileSync } from "node:child_process";
import { mkdir, mkdtempDisposable, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

async function get(url) {
	const response = await fetch(url);
	if (!response.ok)
		throw new Error(`${url}: ${response.status} ${response.statusText}`);
	return response;
}

const repo = "openai/codex";
const { tag_name: tag } = await (
	await get(`https://api.github.com/repos/${repo}/releases/latest`)
).json();
const proto = "codex.code_mode.v1.proto";
const source = await get(
	`https://raw.githubusercontent.com/${repo}/${tag}/codex-rs/code-mode-protocol/src/grpc/${proto}`,
);
await using input = await mkdtempDisposable(
	join(tmpdir(), "born-native-protocol-"),
);
await writeFile(
	join(input.path, proto),
	new Uint8Array(await source.arrayBuffer()),
);
const out = resolve("dist");
await mkdir(out, { recursive: true });
console.log(`Generating ${proto} from ${repo}@${tag}`);
execFileSync("protoc", [`--es_out=${out}`, "--es_opt=target=js+dts", proto], {
	cwd: input.path,
	stdio: "inherit",
});
