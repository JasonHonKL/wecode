// App-level event bridge: one listener each for explain:event and ask:event, routed by requestId.

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  type ReactNode,
} from "react";
import { onAskEvent, onExplainEvent } from "../lib/ipc";
import type { AskEvent, ExplainEvent } from "../types/wire";

type ExplainHandler = (event: ExplainEvent) => void;
type AskHandler = (event: AskEvent) => void;

interface AgentEventsApi {
  subscribeExplain: (requestId: string, handler: ExplainHandler) => () => void;
  subscribeAsk: (requestId: string, handler: AskHandler) => () => void;
}

const AgentEventsContext = createContext<AgentEventsApi | null>(null);

export function AgentEventsProvider({ children }: { children: ReactNode }) {
  const explainHandlers = useRef(new Map<string, ExplainHandler>());
  const askHandlers = useRef(new Map<string, AskHandler>());

  useEffect(() => {
    let disposed = false;
    let offExplain: (() => void) | null = null;
    let offAsk: (() => void) | null = null;

    onExplainEvent((e) => {
      if (!e || !e.requestId) return;
      explainHandlers.current.get(e.requestId)?.(e);
    })
      .then((un) => {
        if (disposed) un();
        else offExplain = un;
      })
      .catch(() => {
        // Event bridge unavailable (plain browser preview): requests still settle via promises.
      });

    onAskEvent((e) => {
      if (!e || !e.requestId) return;
      askHandlers.current.get(e.requestId)?.(e);
    })
      .then((un) => {
        if (disposed) un();
        else offAsk = un;
      })
      .catch(() => {
        // ignore
      });

    return () => {
      disposed = true;
      if (offExplain) offExplain();
      if (offAsk) offAsk();
    };
  }, []);

  const subscribeExplain = useCallback((requestId: string, handler: ExplainHandler) => {
    explainHandlers.current.set(requestId, handler);
    return () => {
      if (explainHandlers.current.get(requestId) === handler) explainHandlers.current.delete(requestId);
    };
  }, []);

  const subscribeAsk = useCallback((requestId: string, handler: AskHandler) => {
    askHandlers.current.set(requestId, handler);
    return () => {
      if (askHandlers.current.get(requestId) === handler) askHandlers.current.delete(requestId);
    };
  }, []);

  const api = useMemo<AgentEventsApi>(
    () => ({ subscribeExplain, subscribeAsk }),
    [subscribeExplain, subscribeAsk],
  );

  return <AgentEventsContext.Provider value={api}>{children}</AgentEventsContext.Provider>;
}

export function useAgentEvents(): AgentEventsApi {
  const ctx = useContext(AgentEventsContext);
  if (!ctx) throw new Error("useAgentEvents must be used inside <AgentEventsProvider>");
  return ctx;
}
