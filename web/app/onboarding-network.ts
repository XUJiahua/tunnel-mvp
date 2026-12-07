import { msg, type Message } from "./i18n/core";

export function validIPAddress(value: string): boolean {
  if (value.includes(":")) {
    if (!/^[0-9a-f:.]+$/i.test(value)) return false;
    try { return new URL(`http://[${value}]`).hostname.startsWith("["); }
    catch { return false; }
  }
  return /^(0|[1-9]\d{0,2})(\.(0|[1-9]\d{0,2})){3}$/.test(value)
    && value.split(".").every((part) => Number(part) <= 255);
}

export function addressInputError(addresses: string[]): Message {
  if (!addresses.length) return "请填写应用服务器的 IP 地址。可以展开下方说明查询，或向应用管理员获取。";
  if (addresses.length > 16) return "最多填写 16 个 IP 地址或网段，请减少后再继续。";
  for (const address of addresses) {
    const parts = address.split("/");
    if (parts.length > 2 || !validIPAddress(parts[0]) || parts.length === 2 && (!/^(0|[1-9]\d*)$/.test(parts[1]) || Number(parts[1]) > (parts[0].includes(":") ? 128 : 32))) {
      return msg("“{value1}”不是有效的 IP 地址或网段。可填写 10.20.1.15；需要整个网段时填写 10.20.1.0/24。", { value1: address });
    }
  }
  return "";
}
