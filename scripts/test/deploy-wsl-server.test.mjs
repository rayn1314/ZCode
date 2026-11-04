import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { renderDeployScript } from "../deploy-wsl-server.mjs";

const exec = promisify(execFile);

// 部署脚本要在 POSIX shell 里跑（sha256sum / kill -0 / pipefail 语义），
// Windows 上只认 Git Bash 自带的 bash，绝不能落 to System32 的 bash.exe——那是 WSL。
async function resolveBash() {
  const candidates =
    process.platform === "win32"
      ? [
          "bash",
          "C:\\Program Files\\Git\\bin\\bash.exe",
          "C:\\Program Files\\Git\\usr\\bin\\bash.exe",
        ]
      : ["bash"];
  for (const candidate of candidates) {
    try {
      await exec(candidate, ["--version"]);
      return candidate;
    } catch {
      // 尝试下一个候选
    }
  }
  return undefined;
}

async function fixture(t, statusJson) {
  const root = await mkdtemp(join(tmpdir(), "wsl-deploy-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "bin"), { recursive: true });
  await mkdir(join(root, "run"), { recursive: true });

  const launcher = join(root, "bin", "zcode");
  await writeFile(
    launcher,
    '#!/usr/bin/env bash\nprintf "%s\\n" "$@" > "$(dirname "$0")/update-args.log"\nexit 0\n',
  );
  await chmod(launcher, 0o755);

  await writeFile(
    join(root, "current.json"),
    JSON.stringify({
      version: "3.17.1",
      releaseId: "3.17.1-linux-x64-oldrelease0000",
      archiveSha256: "0".repeat(64),
    }),
  );
  await writeFile(join(root, "run", "status.json"), statusJson);

  const tarball = join(root, "server.tar.gz");
  await writeFile(tarball, "fake server archive");
  const tarballSha = createHash("sha256")
    .update(await readFile(tarball))
    .digest("hex");

  const scriptPath = join(root, "deploy.sh");
  await writeFile(scriptPath, renderDeployScript());
  await chmod(scriptPath, 0o755);

  return { root, tarball, tarballSha, scriptPath, argsLog: join(root, "bin", "update-args.log") };
}

async function runDeploy(bash, fx, { force, checkOnly }) {
  const { stdout } = await exec(
    bash,
    [fx.scriptPath, fx.tarball, fx.tarballSha, "3.17.1", force ? "1" : "0", checkOnly ? "1" : "0"],
    {
      env: { ...process.env, ZCODE_SERVER_ROOT: fx.root },
    },
  );
  return stdout;
}

test("deploy script tolerates stopped daemon with pid null", async (t) => {
  const bash = await resolveBash();
  if (!bash) t.skip("no POSIX bash available");
  const fx = await fixture(
    t,
    JSON.stringify({ state: "stopped", pid: null, runningTaskCount: 0, version: "3.17.1" }),
  );

  // 回归场景：--check 必须走到检查分支并正常退出，而不是在读取 pid 时被 pipefail 杀死。
  const checkOutput = await runDeploy(bash, fx, { checkOnly: true });
  assert.match(checkOutput, /仅检查/);
  assert.match(checkOutput, /offline/);

  // daemon 离线时真实安装：调用 update --from-archive 且不带 --force，安装后正常退出。
  const installOutput = await runDeploy(bash, fx, { force: false });
  assert.match(installOutput, /server 当前未运行/);
  const args = (await readFile(fx.argsLog, "utf8")).split("\n").filter(Boolean);
  assert.deepEqual(args, ["update", "--from-archive", fx.tarball, "--server-root", fx.root]);
});

test("deploy script skips when tasks are running and force is off", async (t) => {
  const bash = await resolveBash();
  if (!bash) t.skip("no POSIX bash available");
  // pid 用 null：守卫只看 runningTaskCount，避免 kill -0 撞上真实进程的不确定性。
  const fx = await fixture(
    t,
    JSON.stringify({ state: "ready", pid: null, runningTaskCount: 2, version: "3.17.1" }),
  );

  const output = await runDeploy(bash, fx, { force: false });
  assert.match(output, /运行中的任务/);
  await assert.rejects(readFile(fx.argsLog), { code: "ENOENT" });
});

test("deploy script passes --force through to the update command", async (t) => {
  const bash = await resolveBash();
  if (!bash) t.skip("no POSIX bash available");
  const fx = await fixture(
    t,
    JSON.stringify({ state: "ready", pid: null, runningTaskCount: 2, version: "3.17.1" }),
  );

  const output = await runDeploy(bash, fx, { force: true });
  assert.match(output, /开始安装/);
  const args = (await readFile(fx.argsLog, "utf8")).split("\n").filter(Boolean);
  assert.deepEqual(args, [
    "update",
    "--from-archive",
    fx.tarball,
    "--force",
    "--server-root",
    fx.root,
  ]);
});

test("deploy script exits early when the installed archive already matches", async (t) => {
  const bash = await resolveBash();
  if (!bash) t.skip("no POSIX bash available");
  const fx = await fixture(
    t,
    JSON.stringify({ state: "stopped", pid: null, runningTaskCount: 0, version: "3.17.1" }),
  );

  // 把 current.json 的 archiveSha256 改成与目标一致，应直接判“已是最新”。
  await writeFile(
    join(fx.root, "current.json"),
    JSON.stringify({
      version: "3.17.1",
      releaseId: "3.17.1-linux-x64-samerelease000",
      archiveSha256: fx.tarballSha,
    }),
  );

  const output = await runDeploy(bash, fx, { force: false });
  assert.match(output, /已是最新构建/);
  await assert.rejects(readFile(fx.argsLog), { code: "ENOENT" });
});
