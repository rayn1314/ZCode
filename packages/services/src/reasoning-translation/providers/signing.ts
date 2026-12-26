import { createHash, createHmac } from "node:crypto";

/**
 * 国内三家服务商的请求签名（纯函数，便于单测）。
 *
 * 这些服务都用签名而不是简单的 Bearer Key，签名规则容易写错又很难从错误响应里看出来，
 * 所以与网络请求完全解耦：输入固定就是签名所需事实，输出固定就是请求要带的那一段。
 */

function md5Hex(value: string): string {
  return createHash("md5").update(value, "utf8").digest("hex");
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function hmacSha256(key: Buffer | string, value: string): Buffer {
  return createHmac("sha256", key).update(value, "utf8").digest();
}

/** 百度翻译：`sign = md5(appid + q + salt + secret)`，全部小写十六进制。 */
export function buildBaiduSignature(params: {
  appId: string;
  text: string;
  salt: string;
  secretKey: string;
}): string {
  return md5Hex(`${params.appId}${params.text}${params.salt}${params.secretKey}`);
}

/**
 * 腾讯云 API 3.0 的 TC3-HMAC-SHA256 签名。
 *
 * 文档口径：把 method / uri / query / signedHeaders / hashedPayload 拼成规范请求，
 * 再依次用 `TC3+SecretKey`、日期、服务名、`tc3_request` 派生签名密钥。
 */
export function buildTencentCloudAuthorization(params: {
  secretId: string;
  secretKey: string;
  host: string;
  service: string;
  contentType: string;
  payload: string;
  timestampSeconds: number;
}): string {
  const date = new Date(params.timestampSeconds * 1000).toISOString().slice(0, 10);
  const signedHeaders = "content-type;host";
  const canonicalRequest = [
    "POST",
    "/",
    "",
    `content-type:${params.contentType}\nhost:${params.host}\n`,
    signedHeaders,
    sha256Hex(params.payload),
  ].join("\n");
  const scope = `${date}/${params.service}/tc3_request`;
  const stringToSign = [
    "TC3-HMAC-SHA256",
    String(params.timestampSeconds),
    scope,
    sha256Hex(canonicalRequest),
  ].join("\n");
  const secretDate = hmacSha256(`TC3${params.secretKey}`, date);
  const secretService = hmacSha256(secretDate, params.service);
  const secretSigning = hmacSha256(secretService, "tc3_request");
  const signature = hmacSha256(secretSigning, stringToSign).toString("hex");
  return `TC3-HMAC-SHA256 Credential=${params.secretId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
}

/**
 * 阿里云 RPC 风格签名的百分号编码：`encodeURIComponent` 之后再把 `+` `*` `%7E`
 * 修正成文档要求的形态，空格必须是 `%20` 而不是 `+`。
 */
export function aliyunPercentEncode(value: string): string {
  return encodeURIComponent(value).replace(/\+/g, "%20").replace(/\*/g, "%2A").replace(/%7E/g, "~");
}

/**
 * 阿里云 RPC 签名：先把参数按 key 排序拼成规范查询串，再对
 * `GET&%2F&<编码后的查询串>` 做 HMAC-SHA1（密钥是 `AccessKeySecret&`）。
 *
 * 返回值已包含 `Signature`，可直接作为 URL query 发送。
 */
export function buildAliyunSignedQuery(
  params: Readonly<Record<string, string>>,
  accessKeySecret: string,
): string {
  const canonicalizedQuery = Object.keys(params)
    .sort()
    .map((key) => `${aliyunPercentEncode(key)}=${aliyunPercentEncode(params[key] ?? "")}`)
    .join("&");
  const stringToSign = `GET&${aliyunPercentEncode("/")}&${aliyunPercentEncode(canonicalizedQuery)}`;
  const signature = createHmac("sha1", `${accessKeySecret}&`)
    .update(stringToSign, "utf8")
    .digest("base64");
  return `${canonicalizedQuery}&Signature=${aliyunPercentEncode(signature)}`;
}
