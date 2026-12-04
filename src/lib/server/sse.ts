import type { Ledger } from "../domain/ledger.ts";
import { sessionState } from "./session-context.ts";

/** Intervalo do comentário de keep-alive; mantém proxies e o navegador com a conexão aberta. */
export const SSE_HEARTBEAT_MS = 15_000;

/**
 * Server-Sent Events do estado da conta. O token de sessão é a autoridade: a conta é revalidada
 * antes do primeiro payload, antes de cada push e em cada heartbeat. Logout, expiração, sessão
 * reapontada ou erro fecham o stream e removem listener e timer. Estados idênticos ao último
 * enviado são descartados; o stream também fecha quando o cliente desconecta (`signal`).
 */
export function stateEventStream(
  ledger: Ledger,
  token: string | null,
  signal: AbortSignal,
  heartbeatMs = SSE_HEARTBEAT_MS,
): Response {
  const encoder = new TextEncoder();
  let close = () => {};

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      let last = "";
      let accountId: string | null = null;
      let unsubscribe = () => {};
      let heartbeat: ReturnType<typeof setInterval> | undefined;

      const send = (chunk: string) => {
        if (closed) return;
        try { controller.enqueue(encoder.encode(chunk)); } catch { close(); }
      };
      const sessionAccount = () => {
        try { return ledger.accountForSession(token); } catch { return null; }
      };

      close = () => {
        if (closed) return;
        closed = true;
        unsubscribe();
        clearInterval(heartbeat);
        signal.removeEventListener("abort", close);
        try { controller.close(); } catch { /* já fechado */ }
      };

      const push = () => {
        if (closed) return;
        const current = sessionAccount();
        if (current === null || current !== accountId) { close(); return; }
        let json: string;
        try { json = JSON.stringify(sessionState(ledger.state(current), token)); } catch { close(); return; }
        if (json === last) return;
        last = json;
        send(`event: state\ndata: ${json}\n\n`);
      };

      signal.addEventListener("abort", close);
      accountId = sessionAccount();
      if (!accountId || signal.aborted) { close(); return; }

      unsubscribe = ledger.onChange(accountId, push);
      heartbeat = setInterval(() => {
        if (closed) return;
        if (sessionAccount() !== accountId) { close(); return; }
        send(": ping\n\n");
      }, heartbeatMs);
      heartbeat.unref?.();

      send("retry: 3000\n\n"); // reconexão automática do EventSource após 3 s
      push();
    },
    cancel() { close(); },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-store, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
