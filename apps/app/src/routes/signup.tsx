import { ScriptTurnstile } from "@cf-chat/widget-ui/turnstile";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { type CSSProperties, type FormEvent, useRef, useState } from "react";
import { ApiError, apiFetch, type ChallengeResponse } from "../api-client.ts";

export const Route = createFileRoute("/signup")({ component: Signup });

/**
 * The outline shown while Turnstile runs. It marks where the checkbox will
 * appear for the few people who are asked to tick one.
 */
const CHECKING_BOX: CSSProperties = {
  display: "grid",
  gap: "0.75rem",
  padding: "1rem",
  border: "2px dashed var(--line)",
  borderRadius: 8,
  color: "var(--muted)",
  fontSize: "0.875rem",
};

function Signup() {
  const navigate = useNavigate();
  const [error, setError] = useState<string | null>(null);
  // Two waits with different causes. The check is usually a second or two but can
  // take half a minute, too long to sit behind a button that says "Creating".
  const [step, setStep] = useState<"idle" | "checking" | "creating">("idle");
  const checking = step === "checking";
  const challenge = useRef<HTMLDivElement>(null);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    setStep("checking");

    const form = new FormData(event.currentTarget);
    try {
      if (!challenge.current) {
        throw new Error("The challenge container is not mounted");
      }
      // Solved per submit, not on page load: a token is single use and expires,
      // so one from an earlier attempt would be refused. Usually invisible.
      const { turnstileSiteKey } = await apiFetch<ChallengeResponse>("/api/auth/challenge");
      const turnstileToken = await new ScriptTurnstile().solve(turnstileSiteKey, challenge.current);
      setStep("creating");
      await apiFetch("/api/auth/signup", {
        method: "POST",
        body: JSON.stringify({
          name: form.get("name"),
          email: form.get("email"),
          password: form.get("password"),
          tenantName: form.get("tenantName"),
          turnstileToken,
        }),
      });
      await navigate({ to: "/dashboard" });
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.message : "Could not create the account");
    } finally {
      setStep("idle");
    }
  }

  return (
    <main>
      <h1>Create a workspace</h1>
      <p className="lede">You will be the owner. Other people can be invited later.</p>
      <form onSubmit={onSubmit}>
        <label>
          Your name
          <input name="name" autoComplete="name" required />
        </label>
        <label>
          Email
          <input name="email" type="email" autoComplete="email" required />
        </label>
        <label>
          Password
          <input
            name="password"
            type="password"
            autoComplete="new-password"
            minLength={12}
            required
          />
        </label>
        <label>
          Workspace name
          <input name="tenantName" required />
        </label>
        <div style={checking ? CHECKING_BOX : undefined}>
          {/* Always mounted, so screen readers announce the text when it arrives. */}
          <div role="status">
            {checking
              ? "Checking that you are human. This usually takes a few seconds, but a slow connection or an ad blocker can make it longer. If a checkbox appears below, tick it."
              : null}
          </div>
          {checking ? (
            <progress
              aria-label="Human check in progress"
              style={{ width: "100%", accentColor: "var(--accent)" }}
            />
          ) : null}
          <div ref={challenge} />
        </div>
        {error ? <p className="error">{error}</p> : null}
        <button type="submit" disabled={step !== "idle"}>
          {{ idle: "Create workspace", checking: "Checking...", creating: "Creating..." }[step]}
        </button>
      </form>
      <p>
        <Link to="/login">Already have an account?</Link>
      </p>
    </main>
  );
}
