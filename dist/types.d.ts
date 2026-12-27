/**
 * Minimal structural types for the parts of the OpenCode 2.6.x API this
 * plugin touches. Keeping them structural makes the controller testable
 * without constructing branded Effect schema values.
 */
export interface ModelRef {
    providerID: string;
    id: string;
    variant?: string;
}
/** `SessionError.Error` as the retry hook and the execution events carry it. */
export interface SessionErrorInfo {
    type: string;
    message: string;
    status?: number;
    retryAfterMs?: number;
    response?: {
        body: string;
    };
}
export interface SessionInfo {
    id: string;
    parentID?: string;
    agent?: string;
    model?: ModelRef;
    title?: string;
    metadata?: Record<string, unknown>;
    time?: {
        archived?: number | string;
    };
    location?: {
        directory?: string;
    };
}
export type RetryDecision = {
    retry: false;
} | {
    retry: true;
    delay: number;
};
/** Event of the session `retry` hook. The plugin mutates `decision`. */
export interface RetryEvent {
    sessionID: string;
    agent: string;
    model: ModelRef;
    error: SessionErrorInfo;
    attempt: number;
    decision: RetryDecision;
}
/** One message of a `context`/`compaction` hook: a model message plus the stored message's metadata. */
export interface RequestMessage {
    id?: string;
    role?: string;
    content?: unknown;
    metadata?: Record<string, unknown>;
    [key: string]: unknown;
}
/** Event of the session `context` and `compaction` hooks. The plugin rewrites `messages`. */
export interface ContextEvent {
    sessionID: string;
    agent: string;
    model: ModelRef;
    kind?: string;
    system?: unknown;
    messages: RequestMessage[];
    options?: Record<string, unknown>;
}
export type FormValue = string | number | boolean | ReadonlyArray<string>;
export interface FormOption {
    value: string;
    label: string;
    description?: string;
}
export interface FormWhen {
    key: string;
    op: "eq" | "neq";
    value: string | number | boolean;
}
export interface FormStringField {
    key: string;
    type: "string";
    title?: string;
    description?: string;
    required?: boolean;
    hidden?: boolean;
    when?: ReadonlyArray<FormWhen>;
    placeholder?: string;
    default?: string;
    options?: ReadonlyArray<FormOption>;
    custom?: boolean;
}
export interface FormInfo {
    id: string;
    sessionID: string;
    title: string;
    metadata?: Record<string, unknown>;
    fields: ReadonlyArray<FormStringField | Record<string, unknown>>;
}
export type FormState = {
    status: "pending";
} | {
    status: "answered";
    answer: Record<string, FormValue | undefined>;
} | {
    status: "cancelled";
    message?: string;
};
export interface FormDetail extends FormInfo {
    state: FormState;
}
export interface FormDomain {
    create(input: {
        sessionID: string;
        title: string;
        metadata?: Record<string, unknown>;
        fields: ReadonlyArray<FormStringField>;
    }): Promise<FormInfo>;
    get(input: {
        sessionID: string;
        formID: string;
    }): Promise<FormDetail>;
    cancel(input: {
        sessionID: string;
        formID: string;
        message?: string;
    }): Promise<void>;
}
/** One event of `ctx.event.subscribe`. */
export interface DomainEvent {
    type: string;
    data?: Record<string, any>;
    location?: {
        directory?: string;
    };
}
export interface SessionDomain {
    get(input: {
        sessionID: string;
    }): Promise<SessionInfo>;
    update(input: {
        sessionID: string;
        metadata?: Record<string, unknown>;
    }): Promise<void>;
    synthetic(input: {
        sessionID: string;
        id?: string;
        text: string;
        description?: string;
        metadata?: Record<string, unknown>;
        delivery?: "steer" | "queue";
        resume?: boolean;
    }): Promise<unknown>;
    hook(name: string, callback: (event: any) => Promise<void> | void): Promise<{
        dispose?: () => unknown;
    }>;
}
