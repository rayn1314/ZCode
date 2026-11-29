import { describe, expect, it } from "vitest";
import type { ConnectionProfile, SourceServerConnectionStateSnapshot } from "@zcode/shared";
import {
  resolveSourceServerClonePresentation,
  SOURCE_SERVER_CLONE_MESSAGE_IDS,
} from "@/lib/sourceServerClonePresentation.js";

const suspect = {
  conflictingInstanceIds: ["11111111-1111-4111-8111-111111111111"],
  detectedAt: 1000,
};

const profileA: ConnectionProfile = {
  profileId: "17ef20b3-622d-4a53-98c1-0cdff29f3e6d",
  transport: "docker",
  target: { kind: "docker", container: "clone-a" },
  createdAt: 1,
};
const profileB: ConnectionProfile = {
  profileId: "2b64db6e-0e63-4c47-9135-c8a5092b2a68",
  transport: "docker",
  target: { kind: "docker", container: "clone-b" },
  createdAt: 1,
};

function state(
  profileId: string,
  overrides: Partial<SourceServerConnectionStateSnapshot> = {},
): SourceServerConnectionStateSnapshot {
  return {
    profileId,
    state: "online",
    updatedAt: 100,
    ...overrides,
  };
}

describe("resolveSourceServerClonePresentation", () => {
  it("exposes the shared copy ids for banner, badge, toast and actions", () => {
    // 文案键是 UI 验收面的一部分：横幅/徽标/toast/两个动作各一条，五份 locale 同步。
    expect(Object.values(SOURCE_SERVER_CLONE_MESSAGE_IDS)).toEqual([
      "settings.source.cloneSuspectBadge",
      "settings.source.cloneSuspectTitle",
      "settings.source.cloneSuspectDescription",
      "settings.source.cloneSuspectReidentity",
      "settings.source.cloneSuspectSameMachine",
      "sourceServer.cloneReidentityCompletedToast",
      "sourceServer.cloneReidentityFailedToast",
      "sourceServer.cloneSuspectDetectedToast",
    ]);
  });

  it("returns null when no involved connection carries a suspect", () => {
    expect(
      resolveSourceServerClonePresentation({
        profiles: [profileA],
        states: [state(profileA.profileId)],
      }),
    ).toBeNull();
    expect(resolveSourceServerClonePresentation({ profiles: [profileA], states: [] })).toBeNull();
  });

  it("prefers the online connection as the reidentity target and falls back to recency", () => {
    const presentation = resolveSourceServerClonePresentation({
      profiles: [profileA, profileB],
      states: [
        state(profileA.profileId, { state: "retrying", updatedAt: 500, cloneSuspect: suspect }),
        state(profileB.profileId, { state: "online", cloneSuspect: suspect }),
      ],
    });
    // 在线连接承载当前会话：重置它的 daemon 后由它的重连握手确认新身份。
    expect(presentation?.reidentityProfileId).toBe(profileB.profileId);
    expect(presentation?.suspect).toEqual(suspect);
    const offline = resolveSourceServerClonePresentation({
      profiles: [profileA, profileB],
      states: [
        state(profileA.profileId, { state: "offline", updatedAt: 500, cloneSuspect: suspect }),
        state(profileB.profileId, { state: "offline", updatedAt: 300, cloneSuspect: suspect }),
      ],
    });
    expect(offline?.reidentityProfileId).toBe(profileA.profileId);
  });

  it("ignores retired connections even when a stale state still carries the suspect", () => {
    const retiredProfile: ConnectionProfile = { ...profileA, lifecycleState: "retired" };
    expect(
      resolveSourceServerClonePresentation({
        profiles: [retiredProfile],
        states: [state(profileA.profileId, { cloneSuspect: suspect })],
      }),
    ).toBeNull();
  });
});
