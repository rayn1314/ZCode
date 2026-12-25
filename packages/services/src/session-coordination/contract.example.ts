import type { ISessionCoordinationService } from "./contract.js";

export async function listCoordinationGroups(service: ISessionCoordinationService) {
  return service.listGroups();
}
