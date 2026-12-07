import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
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
const out = resolve("dist");
const name = "codex.code_mode.v1";
if (
	process.argv.includes("--if-missing") &&
	existsSync(join(out, `${name}_pb.d.ts`))
)
	process.exit(0);
const release = await fetch(`https://github.com/${repo}/releases/latest`, {
	method: "HEAD",
	redirect: "manual",
});
const location = release.headers.get("location");
if (!location || release.status < 300 || release.status >= 400)
	throw new Error(`Missing Codex release redirect (${release.status})`);
const tag = new URL(location, release.url).pathname.split("/").at(-1);
const proto = `${name}.proto`;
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
await mkdir(out, { recursive: true });
console.log(`Generating ${proto} from ${repo}@${tag}`);
execFileSync("protoc", [`--es_out=${out}`, "--es_opt=target=js+dts", proto], {
	cwd: input.path,
	stdio: "inherit",
});
