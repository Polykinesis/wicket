import { ScriptTurnstile } from "@cf-chat/widget-ui/turnstile";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { type FormEvent, useRef, useState } from "react";
import { ApiError, apiFetch, type ChallengeResponse } from "../api-client.ts";

export const Route = createFileRoute("/signup")({ component: Signup });

function Signup() {
  const navigate = useNavigate();
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const challenge = useRef<HTMLDivElement>(null);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    setPending(true);

    const form = new FormData(event.currentTarget);
    try {
      if (!challenge.current) {
        throw new Error("The challenge container is not mounted");
      }
      // Solved per submit, not on page load: a token is single use and expires,
      // so one from an earlier attempt would be refused. Usually invisible.
      const { turnstileSiteKey } = await apiFetch<ChallengeResponse>("/api/auth/challenge");
      const turnstileToken = await new ScriptTurnstile().solve(turnstileSiteKey, challenge.current);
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
      setPending(false);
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
        <div ref={challenge} />
        {error ? <p className="error">{error}</p> : null}
        <button type="submit" disabled={pending}>
          {pending ? "Creating..." : "Create workspace"}
        </button>
      </form>
      <p>
        <Link to="/login">Already have an account?</Link>
      </p>
    </main>
  );
}
