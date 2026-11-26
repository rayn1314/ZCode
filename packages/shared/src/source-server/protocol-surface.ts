import { zcodeProtocolMethods } from "../zcode-protocol/index.js";
import { commandPayloadSchemas } from "../zcode-protocol-v4/command.js";

/**
 * 协议面指纹：两端能正常对话，就必须算出同一个值。
 *
 * 判定对象只取「命令名 + 协议方法名」这一层。客户端发一条对端根本不认识的命令，是「本机能用、
 * 远端报错」的唯一共同机制（2026-11-24 `setSubagentModelOverride` 事故：客户端含该命令、云机
 * 产物里没有，命令被网关拒绝，界面只弹通用的「保存失败」）。
 *
 * 为什么不取 commit：commit 每提交一次就变，连文档与界面改动都会变。用它做硬门禁会让每次
 * 重新打包都把远端判死，必须先传一份上百 MB 的服务端归档才能再连上（2026-11-27 实测：云机
 * 4.0.0 产物烘的是 `19212f0a`，客户端已是 `7a8c182b`，而两者协议面完全一致）。commit 更适合
 * 回答「远端是不是旧构建」，不适合回答「还能不能对话」。
 *
 * 为什么不取 schema 内部结构：那需要稳定序列化 zod 对象，跨构建版本不可靠；命令增删已经覆盖
 * 了真正会打断对话的那类漂移。语义层面的改动不在这一层判定（见 spec 的边界）。
 *
 * 本模块只能被「已经处在协议图里」的消费侧引用（当前是 `current-compatibility-manifest.ts`）。
 * `compatibility.ts` 本身刻意不引协议图：它被 `server-remote.ts` 在模块求值期引用，若同时
 * 反向拉入 command → index → validationAppSettings → source-server/contracts → server-remote，
 * 会形成跨方向的环，让 schema 在求值期拿到 undefined。
 */
function fnv1a32(input: string, seed: number): number {
  let hash = seed >>> 0;
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function toHex8(value: number): string {
  return value.toString(16).padStart(8, "0");
}

/**
 * 纯函数版本，便于用固定输入做回归断言。
 *
 * 用两个种子拼成 16 位十六进制，而不是直接引入 `node:crypto`：shared 是会被打包进各端产物的
 * 公共包，不引入 Node 专属依赖才不用关心消费方是不是浏览器环境。
 */
export function computeProtocolSurfaceFingerprint(
  commands: Iterable<string>,
  methods: Iterable<string> = [],
): string {
  // JSON 序列化而不是用分隔符拼接：拼接会让含分隔符的名字伪造出同一份载荷。
  const payload = JSON.stringify({
    commands: [...commands].sort(),
    methods: [...methods].sort(),
  });
  return `${toHex8(fnv1a32(payload, 0x811c9dc5))}${toHex8(fnv1a32(payload, 0x01000193))}`;
}

export const ZCODE_PROTOCOL_SURFACE = computeProtocolSurfaceFingerprint(
  Object.keys(commandPayloadSchemas),
  Object.values(zcodeProtocolMethods),
);
