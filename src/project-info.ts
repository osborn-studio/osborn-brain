export interface ProjectInfo {
  name: "OSBORN Brain";
  phase: "p0b";
  sensitiveSourcesEnabled: false;
}

export function getProjectInfo(): ProjectInfo {
  return {
    name: "OSBORN Brain",
    phase: "p0b",
    sensitiveSourcesEnabled: false,
  };
}
