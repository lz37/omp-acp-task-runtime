/** Stable error codes surfaced by the thin ACP runtime. */
export type AcpRuntimeErrorCode =
	| "profile_invalid"
	| "preflight_failed"
	| "spawn_failed"
	| "initialize_failed"
	| "session_failed"
	| "model_unsupported"
	| "mode_unsupported"
	| "auth_required"
	| "peer_exited"
	| "turn_in_progress"
	| "cancelled"
	| "disposed"
	| "gateway_unavailable";

/** Error with a stable, assertable code. */
export class AcpRuntimeError extends Error {
	readonly code: AcpRuntimeErrorCode;

	constructor(code: AcpRuntimeErrorCode, message: string, options?: { cause?: unknown }) {
		super(message, options);
		this.name = "AcpRuntimeError";
		this.code = code;
	}
}

/** Advertised remote model option value. */
export interface AdvertisedModel {
	value: string;
	name: string;
}

/** Fail-loud remote model mismatch; never silently runs a different model. */
export class AcpModelSelectionError extends AcpRuntimeError {
	readonly requested: string;
	readonly advertised: AdvertisedModel[];

	constructor(requested: string, advertised: AdvertisedModel[], detail?: string) {
		const list =
			advertised.length === 0
				? "the remote agent advertised no model selector"
				: `advertised models: ${advertised.map(model => `${model.value} (${model.name})`).join(", ")}`;
		super(
			"model_unsupported",
			`Remote model ${JSON.stringify(requested)} is not supported; ${list}.` + (detail ? ` ${detail}` : ""),
		);
		this.requested = requested;
		this.advertised = advertised;
	}
}
