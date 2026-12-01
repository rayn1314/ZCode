import { describe, expect, it } from "vitest";
import type { RemoteConnectionPresentationInput } from "@/lib/remoteConnectionPresentation.js";
import {
  buildLedgerTargets,
  findLedgerTarget,
  resolveSelectableTargetKey,
} from "@/settings/usage-stats/ledger/ledgerDeviceTargets.js";

function input(
  state: RemoteConnectionPresentationInput["state"],
  displayName?: string,
): RemoteConnectionPresentationInput {
  return {
    state,
    target: { kind: "ssh", host: `${displayName ?? "host"}.example`, username: "user" },
    displayName,
  };
}

function deviceMap(
  entries: Array<[string, RemoteConnectionPresentationInput]>,
): ReadonlyMap<string, RemoteConnectionPresentationInput> {
  return new Map(entries);
}

describe("ledger device targets", () => {
  it("keeps online devices selectable and offline devices visible but disabled", () => {
    const targets = buildLedgerTargets({
      inputs: deviceMap([
        ["srv-a", input("online", "Alpha")],
        ["srv-b", input("offline", "Beta")],
      ]),
      canAttachRemote: true,
      localLabel: "This computer",
    });

    expect(targets).toEqual([
      { kind: "local", key: "local", label: "This computer" },
      {
        kind: "remote",
        key: "remote:srv-a",
        sourceServerId: "srv-a",
        label: "Alpha",
        disabled: false,
      },
      {
        kind: "remote",
        key: "remote:srv-b",
        sourceServerId: "srv-b",
        label: "Beta",
        disabled: true,
      },
    ]);
  });

  it("shows only the local target when attachments are not supported", () => {
    const targets = buildLedgerTargets({
      inputs: deviceMap([["srv-a", input("online", "Alpha")]]),
      canAttachRemote: false,
      localLabel: "Local",
    });

    expect(targets).toEqual([{ kind: "local", key: "local", label: "Local" }]);
  });

  it("uses the device-list display name first and falls back to the input name", () => {
    const targets = buildLedgerTargets({
      inputs: deviceMap([
        ["srv-a", input("online", "Fallback")],
        ["srv-b", input("online")],
      ]),
      displayNames: new Map([["srv-a", "Registry name"]]),
      canAttachRemote: true,
      localLabel: "Local",
    });

    expect(targets.map((target) => target.label)).toEqual([
      "Local",
      "host.example",
      "Registry name",
    ]);
  });

  it("sorts deterministically regardless of input order", () => {
    const entries: Array<[string, RemoteConnectionPresentationInput]> = [
      ["srv-c", input("online", "Gamma")],
      ["srv-a", input("online", "Alpha")],
      ["srv-b", input("online", "Beta")],
    ];
    const forward = buildLedgerTargets({
      inputs: deviceMap(entries),
      canAttachRemote: true,
      localLabel: "Local",
    });
    const reversed = buildLedgerTargets({
      inputs: deviceMap([...entries].reverse()),
      canAttachRemote: true,
      localLabel: "Local",
    });

    expect(forward.map((target) => target.key)).toEqual([
      "local",
      "remote:srv-a",
      "remote:srv-b",
      "remote:srv-c",
    ]);
    expect(reversed.map((target) => target.key)).toEqual(forward.map((target) => target.key));
  });

  it("restores a saved target only when it exists and is selectable", () => {
    const targets = buildLedgerTargets({
      inputs: deviceMap([
        ["srv-online", input("online", "Alpha")],
        ["srv-offline", input("offline", "Beta")],
      ]),
      canAttachRemote: true,
      localLabel: "Local",
    });

    expect(resolveSelectableTargetKey("remote:srv-online", targets)).toBe("remote:srv-online");
    expect(resolveSelectableTargetKey("remote:srv-offline", targets)).toBe("local");
    expect(resolveSelectableTargetKey("remote:removed", targets)).toBe("local");
    expect(resolveSelectableTargetKey("local", targets)).toBe("local");
    expect(findLedgerTarget(targets, "remote:srv-online")?.kind).toBe("remote");
  });
});
