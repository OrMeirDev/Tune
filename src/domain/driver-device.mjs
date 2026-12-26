// A Windows Update offer can use a generic or missing identifier. Never infer
// an installed version from a prefix or from one of several identical devices.
const identifier = value => typeof value === 'string' ? value.trim().toUpperCase() : '';

export function driverDevices(devices, updates) {
  const byId = new Map();
  for (const device of devices || []) {
    const key = identifier(device.hwid);
    if (key) byId.set(key, byId.has(key) ? null : device);
  }
  const findDevice = update => byId.get(identifier(update.hwid)) || null;
  const matched = new Set((updates || []).map(findDevice));
  // Several packages can target the same device. If an offer cannot be
  // attributed, there is no reliable count of fully updated devices.
  const upToDate = !devices || !updates || matched.has(null) ? null : devices.length - matched.size;
  return { findDevice, upToDate };
}
