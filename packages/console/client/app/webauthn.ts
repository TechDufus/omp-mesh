// Passkeys in the browser: registering one and confirming with one. What the browser is asked for comes from the relay,
// which checks everything it gets back.
import type { Me } from "@omp-mesh/api";
import { api, Explained } from "./store";

const toBytes = (text: string) => Uint8Array.from(atob(text.replaceAll("-", "+").replaceAll("_", "/")), character => character.charCodeAt(0));

const toText = (bytes: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");

const descriptors = (list: readonly { id: string; transports: readonly string[] }[]): PublicKeyCredentialDescriptor[] =>
	// The transports are told back to the browser as it gave them.
	list.map(each => ({ type: "public-key", id: toBytes(each.id), transports: each.transports as AuthenticatorTransport[] }));

/** Why the browser did not do it, in words for the person in front of it. */
function refused(cause: unknown): unknown {
	if (!(cause instanceof DOMException)) return cause;
	switch (cause.name) {
		case "NotAllowedError":
			return new Explained("Nothing was confirmed: it was cancelled, it took too long, or this device has no passkey for this relay.");
		case "InvalidStateError":
			return new Explained("This device already has a passkey of yours for this relay.");
		case "SecurityError":
			return new Explained("Passkeys do not work at this address.");
		default:
			return new Explained(`The browser could not use a passkey: ${cause.message}`);
	}
}

function supported(): void {
	if (!window.PublicKeyCredential) throw new Explained("This browser cannot use passkeys here. They need https, or http://localhost.");
}

/** Gets the session the rights of its person's role. */
export async function confirmWithPasskey(): Promise<Me> {
	supported();
	const options = await api("session.passkeyOptions", {});
	const credential = await navigator.credentials
		.get({ publicKey: { challenge: toBytes(options.challenge), rpId: options.rp_id, allowCredentials: descriptors(options.allow), userVerification: "required", timeout: options.timeout_ms } })
		.catch((cause: unknown) => {
			throw refused(cause);
		});
	if (!(credential instanceof PublicKeyCredential) || !(credential.response instanceof AuthenticatorAssertionResponse)) throw new Explained("The browser gave no passkey.");
	const { clientDataJSON, authenticatorData, signature, userHandle } = credential.response;
	return api("session.passkey", {
		credential_id: toText(credential.rawId),
		client_data: toText(clientDataJSON),
		authenticator_data: toText(authenticatorData),
		signature: toText(signature),
		...(userHandle && userHandle.byteLength > 0 ? { user_handle: toText(userHandle) } : {}),
	});
}

/** Makes a passkey on this device and tells the relay. `code` is what an owner made, for somebody's first one. */
export async function registerPasskey(name: string, code?: string): Promise<Me> {
	supported();
	const given = code ? { code } : {};
	const options = await api("me.passkeyOptions", given);
	const credential = await navigator.credentials
		.create({
			publicKey: {
				challenge: toBytes(options.challenge),
				rp: options.rp,
				user: { id: toBytes(options.user.id), name: options.user.name, displayName: options.user.display_name },
				pubKeyCredParams: options.algorithms.map(alg => ({ type: "public-key", alg })),
				excludeCredentials: descriptors(options.exclude),
				authenticatorSelection: { userVerification: "required", residentKey: "preferred" },
				attestation: "none",
				timeout: options.timeout_ms,
			},
		})
		.catch((cause: unknown) => {
			throw refused(cause);
		});
	if (!(credential instanceof PublicKeyCredential) || !(credential.response instanceof AuthenticatorAttestationResponse)) throw new Explained("The browser made no passkey.");
	return api("me.registerPasskey", {
		...given,
		name,
		credential_id: toText(credential.rawId),
		client_data: toText(credential.response.clientDataJSON),
		attestation_object: toText(credential.response.attestationObject),
		transports: credential.response.getTransports(),
	});
}
