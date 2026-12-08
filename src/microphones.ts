export type Microphone = { id: string; label: string };

export function savedMicrophone(value: string | null): Microphone | null {
  try {
    const mic = JSON.parse(value ?? "null");
    return mic && typeof mic.id === "string" && mic.id && typeof mic.label === "string" ? mic : null;
  } catch {
    return null;
  }
}

export async function listMicrophones(): Promise<Microphone[]> {
  const devices = await navigator.mediaDevices.enumerateDevices();
  return devices.filter(d => d.kind === "audioinput" && d.deviceId && d.deviceId !== "default" && d.deviceId !== "communications")
    .map(d => ({ id: d.deviceId, label: d.label }));
}

// A webview may rotate origin-scoped device IDs between launches.
export function matchMicrophone(saved: Microphone | null, devices: Microphone[]): Microphone | undefined {
  if (!saved) return;
  const exact = devices.find(d => d.id === saved.id);
  if (exact) return exact;
  const named = devices.filter(d => saved.label && d.label === saved.label);
  if (named.length === 1) return named[0];
}
