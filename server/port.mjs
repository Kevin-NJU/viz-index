// 服务、离线入口和两个VBS启动器使用相同的环境变量优先级。
export function getPort(fallback = 4320) {
  const value = process.env.VIZ_PORT || process.env.PORT || String(fallback);
  if (!/^[1-9][0-9]{0,4}$/.test(value) || Number(value) > 65535) {
    throw new Error('端口必须是1到65535之间的十进制整数');
  }
  return Number(value);
}
