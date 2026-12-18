import type { VoiceAudioDevice } from "../contracts/messages.js";

export type HostDeviceResolutionKind =
  | "default"
  | "explicit_host"
  | "mapped_by_label"
  | "fallback_default";

export interface HostDeviceResolution {
  readonly hostDeviceId: string;
  readonly resolvedLabel: string | null;
  readonly resolution: HostDeviceResolutionKind;
  readonly fallbackNotice: string | null;
}

const LEADING_ROLE_PREFIX = /^(?:default|communications)\s*-\s*/i;
const TRAILING_ROLE_SUFFIX = /\s*\((?:default|communications)\)\s*$/i;

/**
 * Normalizes audio device labels across browser Web Audio APIs and OS host
 * backends (e.g. stripping "Default - " prefixes so matching stays conservative).
 */
export function normalizeAudioDeviceLabel(label: string): string {
  return label
    .trim()
    .replace(LEADING_ROLE_PREFIX, "")
    .replace(TRAILING_ROLE_SUFFIX, "")
    .replace(/\s+/g, " ")
    .toLowerCase();
}

/**
 * Returns true when `deviceId` explicitly identifies a host-backend device
 * (e.g. `host:0`, `host:1`, or a known Linux Pulse/ALSA host entry).
 */
export function isExplicitHostDeviceId(
  deviceId: string,
  knownDevices: readonly VoiceAudioDevice[]
): boolean {
  const trimmed = deviceId.trim();
  if (trimmed === "" || trimmed === "default") {
    return false;
  }
  if (trimmed.startsWith("host:")) {
    return true;
  }
  return knownDevices.some(
    (device) =>
      device.kind === "audioinput" && device.backend === "host" && device.id === trimmed
  );
}

/**
 * Resolves a requested input device ID onto a host-capture-compatible ID.
 * Never passes an unmapped opaque Webview/browser device ID to the host backend.
 */
export function resolveHostInputDevice(options: {
  readonly requestedDeviceId: string;
  readonly knownDevices: readonly VoiceAudioDevice[];
  readonly sourceHintLabel?: string;
}): HostDeviceResolution {
  const requested = options.requestedDeviceId.trim();
  if (requested === "" || requested === "default") {
    return {
      hostDeviceId: "default",
      resolvedLabel: null,
      resolution: "default",
      fallbackNotice: null,
    };
  }

  const hostInputs = options.knownDevices.filter(
    (device) => device.kind === "audioinput" && device.backend === "host"
  );

  if (isExplicitHostDeviceId(requested, options.knownDevices)) {
    const matchedHost = hostInputs.find((device) => device.id === requested);
    return {
      hostDeviceId: requested,
      resolvedLabel: matchedHost?.label ?? null,
      resolution: "explicit_host",
      fallbackNotice: null,
    };
  }

  const webviewDevice = options.knownDevices.find(
    (device) =>
      device.kind === "audioinput" && device.backend === "webview" && device.id === requested
  );
  const sourceLabel = options.sourceHintLabel?.trim() || webviewDevice?.label.trim() || "";

  if (sourceLabel !== "" && hostInputs.length > 0) {
    const normalizedSource = normalizeAudioDeviceLabel(sourceLabel);
    if (normalizedSource !== "") {
      const exactMatches = hostInputs.filter(
        (hostDev) => normalizeAudioDeviceLabel(hostDev.label) === normalizedSource
      );
      if (exactMatches.length === 1 && exactMatches[0] !== undefined) {
        const matched = exactMatches[0];
        return {
          hostDeviceId: matched.id,
          resolvedLabel: matched.label,
          resolution: "mapped_by_label",
          fallbackNotice: `Webview microphone "${sourceLabel}" is unavailable; switched to matching host microphone "${matched.label}".`,
        };
      }

      // Windows WinMM WAVEINCAPS truncates host device labels at 31 characters.
      // Only try directional prefix matching when there are no exact matches (single or ambiguous),
      // and never accept a shorter Webview label as sufficient evidence for a longer host device.
      if (exactMatches.length === 0) {
        const prefixMatches = hostInputs.filter((hostDev) => {
          const normHost = normalizeAudioDeviceLabel(hostDev.label);
          return (
            normHost.length >= 20 &&
            normalizedSource.length > normHost.length &&
            normalizedSource.startsWith(normHost)
          );
        });
        if (prefixMatches.length === 1 && prefixMatches[0] !== undefined) {
          const matched = prefixMatches[0];
          return {
            hostDeviceId: matched.id,
            resolvedLabel: matched.label,
            resolution: "mapped_by_label",
            fallbackNotice: `Webview microphone "${sourceLabel}" is unavailable; switched to matching host microphone "${matched.label}".`,
          };
        }
      }
    }
  }

  return {
    hostDeviceId: "default",
    resolvedLabel: "System Default Microphone",
    resolution: "fallback_default",
    fallbackNotice:
      sourceLabel !== ""
        ? `Webview microphone "${sourceLabel}" is unavailable in host capture; using System Default Microphone instead.`
        : "Selected Webview microphone is unavailable in host capture; using System Default Microphone instead.",
  };
}

export type OutputRoutingTarget =
  | {
      readonly transport: "webview";
      readonly deviceId: string;
      readonly resolvedLabel: string | null;
      readonly fallbackNotice: string | null;
    }
  | {
      readonly transport: "host";
      readonly deviceId: string;
      readonly resolvedLabel: string | null;
      readonly fallbackNotice: string | null;
    };

export function isExplicitHostOutputDeviceId(
  deviceId: string,
  knownDevices: readonly VoiceAudioDevice[]
): boolean {
  const trimmed = deviceId.trim();
  if (trimmed === "" || trimmed === "default") {
    return false;
  }
  if (trimmed.startsWith("host-out:")) {
    return true;
  }
  return knownDevices.some(
    (device) =>
      device.kind === "audiooutput" && device.backend === "host" && device.id === trimmed
  );
}

/**
 * Resolves a requested speaker/output device ID across Webview `setSinkId` and
 * OS host audio output transports without silently misrouting to another endpoint.
 */
export function resolveOutputDevice(options: {
  readonly requestedDeviceId: string;
  readonly knownDevices: readonly VoiceAudioDevice[];
  readonly webviewSetSinkIdSupported: boolean;
  readonly hostPlaybackSupported: boolean;
}): OutputRoutingTarget {
  const requested = options.requestedDeviceId.trim();
  if (requested === "" || requested === "default") {
    return {
      transport: "webview",
      deviceId: "default",
      resolvedLabel: "System Default Output",
      fallbackNotice: null,
    };
  }

  const webviewOutputs = options.knownDevices.filter(
    (d) => d.kind === "audiooutput" && d.backend === "webview"
  );
  const hostOutputs = options.knownDevices.filter(
    (d) => d.kind === "audiooutput" && d.backend === "host"
  );

  if (isExplicitHostOutputDeviceId(requested, options.knownDevices)) {
    const hostDev = hostOutputs.find((d) => d.id === requested);
    const hostNorm = hostDev ? normalizeAudioDeviceLabel(hostDev.label) : "";

    // If the runtime allows Webview setSinkId and exposes a 1-to-1 matching label,
    // use Webview <audio>.setSinkId() for zero-drop mid-speech switching.
    if (options.webviewSetSinkIdSupported && hostNorm !== "") {
      const exactWv = webviewOutputs.filter(
        (wv) => normalizeAudioDeviceLabel(wv.label) === hostNorm
      );
      if (exactWv.length === 1 && exactWv[0] !== undefined) {
        return {
          transport: "webview",
          deviceId: exactWv[0].id,
          resolvedLabel: exactWv[0].label,
          fallbackNotice: null,
        };
      }
      const prefixWv = webviewOutputs.filter((wv) => {
        const wvNorm = normalizeAudioDeviceLabel(wv.label);
        return wvNorm.length > hostNorm.length && hostNorm.length >= 20 && wvNorm.startsWith(hostNorm);
      });
      if (prefixWv.length === 1 && prefixWv[0] !== undefined) {
        return {
          transport: "webview",
          deviceId: prefixWv[0].id,
          resolvedLabel: prefixWv[0].label,
          fallbackNotice: null,
        };
      }
    }

    if (options.hostPlaybackSupported) {
      return {
        transport: "host",
        deviceId: requested,
        resolvedLabel: hostDev?.label ?? requested,
        fallbackNotice: null,
      };
    }

    return {
      transport: "webview",
      deviceId: "default",
      resolvedLabel: "System Default Output",
      fallbackNotice: `Host-enumerated output "${hostDev?.label ?? requested}" requires OS default Webview routing in this runtime; using System Default Output.`,
    };
  }

  const webviewDev = webviewOutputs.find((d) => d.id === requested);
  if (options.webviewSetSinkIdSupported || webviewDev === undefined) {
    return {
      transport: "webview",
      deviceId: requested,
      resolvedLabel: webviewDev?.label ?? null,
      fallbackNotice: null,
    };
  }

  if (options.hostPlaybackSupported && hostOutputs.length > 0) {
    const wvNorm = normalizeAudioDeviceLabel(webviewDev.label);
    const exactHost = hostOutputs.filter(
      (h) => normalizeAudioDeviceLabel(h.label) === wvNorm
    );
    if (exactHost.length === 1 && exactHost[0] !== undefined) {
      return {
        transport: "host",
        deviceId: exactHost[0].id,
        resolvedLabel: exactHost[0].label,
        fallbackNotice: null,
      };
    }
  }

  return {
    transport: "webview",
    deviceId: "default",
    resolvedLabel: "System Default Output",
    fallbackNotice: `Per-device Webview output switching is unavailable for "${webviewDev.label}"; using System Default Output.`,
  };
}
