export class UnmanagedLaunchError extends Error {
  constructor() {
    super("Harness extensions require managed launcher startup; ordinary Pi discovery is blocked.");
    this.name = "UnmanagedLaunchError";
  }
}

export class FeaturePendingError extends Error {
  constructor(feature: string) {
    super(`Extension '${feature}' is scaffolding only; implement its registration before managed startup.`);
    this.name = "FeaturePendingError";
  }
}

export class ContractError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ContractError";
  }
}
