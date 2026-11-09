// @vitest-environment jsdom
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useOffPeakTaskStore } from "@/store/offPeakTaskStore.js";

/** 两条通道的替身：只有被真正调用的一方会留下记录。 */
function createOffPeakServices(label: string) {
  const calls = {
    list: vi.fn(async () => []),
    grayConfig: vi.fn(async () => null),
    support: vi.fn(async () => ({ supported: false })),
    availability: vi.fn(async () => null),
  };
  return {
    label,
    calls,
    services: {
      offPeakTaskService: {
        list: calls.list,
        getCodingPlanSupport: calls.support,
        getOffPeakClientConfig: calls.grayConfig,
        getTakeNumberAvailability: calls.availability,
      },
      codingPlanSubscriptionService: {
        getOffPeakClientConfig: calls.grayConfig,
        getCodingPlanSupport: calls.support,
      },
    },
  };
}

const base = createOffPeakServices("base");
const tab = createOffPeakServices("tab");

vi.mock("@/hooks/useWorkspaceServices.js", () => ({
  useBaseWorkspaceServices: () => base.services,
}));
// 模拟远端 tab：当前 tab 的 useServices() 指向云机 host。
vi.mock("@/hooks/useServices.js", () => ({
  useServices: () => tab.services,
  useOptionalServices: () => tab.services,
}));

const { useOffPeakEligibility } = await import("@/hooks/useOffPeakEligibility.js");

beforeEach(() => {
  useOffPeakTaskStore.setState({
    tasks: [],
    loading: false,
    error: null,
    grayConfig: null,
    codingPlanSupport: null,
    takeNumberAvailability: null,
    takeNumberAvailabilityStatus: "idle",
    operationId: null,
  });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("off-peak eligibility authority", () => {
  it("queries eligibility and tasks through the local-authority channel, never the remote tab", async () => {
    // 入口在远端 tab 是隐藏的，但资格查询仍会挂载：曾经它跟着 useServices() 打到云机 host。
    renderHook(() => useOffPeakEligibility(null, undefined));

    await waitFor(() => expect(base.calls.list).toHaveBeenCalled());
    expect(base.calls.grayConfig).toHaveBeenCalled();
    expect(base.calls.support).toHaveBeenCalled();
    expect(tab.calls.list).not.toHaveBeenCalled();
    expect(tab.calls.grayConfig).not.toHaveBeenCalled();
    expect(tab.calls.support).not.toHaveBeenCalled();
  });
});
