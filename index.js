export class TimeoutError extends Error {
	name = 'TimeoutError';

	constructor(message, options) {
		super(message, options);
		// V8-only, and it does exactly one thing here: it hides this constructor frame from the stack.
		// eslint-disable-next-line unicorn/no-useless-error-capture-stack-trace, unicorn/no-nonstandard-builtin-properties
		Error.captureStackTrace?.(this, TimeoutError);
	}
}

// An `AbortSignal` always has a reason once aborted, and that reason is whatever the caller passed to `abort()`, including `null`. Only hand-rolled signal objects can lack the property entirely.
const getAbortedReason = signal => 'reason' in signal
	? signal.reason
	: new DOMException('This operation was aborted.', 'AbortError');

// `setTimeout` stores its delay in a 32-bit signed integer, so this is the largest delay it can represent.
const maximumDelay = (2 ** 31) - 1;

const getOptionsError = (milliseconds, customTimers, deadline) => {
	if (typeof milliseconds !== 'number' || Math.sign(milliseconds) !== 1) {
		return new TypeError(`Expected \`milliseconds\` to be a positive number, got \`${milliseconds}\``);
	}

	if (deadline !== undefined) {
		const time = deadline instanceof Date ? deadline.getTime() : deadline;
		if (typeof time !== 'number' || !Number.isFinite(time)) {
			return new TypeError(`Expected \`deadline\` to be a finite timestamp or a valid \`Date\`, got \`${deadline}\``);
		}
	}

	if (typeof customTimers?.setTimeout !== 'function' || typeof customTimers?.clearTimeout !== 'function') {
		return new TypeError('Expected `customTimers` to have a `setTimeout` and a `clearTimeout` function');
	}
};

export default function pTimeout(promise, options) {
	const {
		milliseconds,
		deadline,
		fallback,
		message,
		customTimers = {setTimeout, clearTimeout},
		signal,
	} = options;

	// A `deadline` is shared by every stage of the operation, so a stage only ever waits for what is left of it. Its own `milliseconds` can narrow the wait, never widen it past the deadline.
	const remaining = deadline === undefined
		? undefined
		: (deadline instanceof Date ? deadline.getTime() : deadline) - Date.now();
	const effectiveMilliseconds = remaining === undefined ? milliseconds : Math.min(milliseconds, remaining);

	let timer;
	let abortHandler;

	// Best-effort cancellation of the input, so a throwing `.cancel()` can neither escape the timer callback as an uncaught exception nor prevent us from settling. Anything that is not callable is skipped by the same `try`. It always runs after the outcome is decided, as `.cancel()` may settle the input synchronously through the handlers we passed to `then`.
	const cancelInput = () => {
		try {
			promise.cancel?.();
		} catch {
			// Ignored: the outcome matters more than a failure to stop the work early.
		}
	};

	const wrappedPromise = new Promise((resolve, reject) => {
		const abort = () => {
			reject(getAbortedReason(signal));
			// The caller no longer wants the result, so stop the underlying work, the same as a timeout does.
			cancelInput();
		};

		const optionsError = getOptionsError(milliseconds, customTimers, deadline);

		// We create the error outside of `setTimeout` to preserve the stack trace, but only when the timeout can actually reject with it, since capturing a stack trace is expensive and most promises settle first.
		const timeoutError = optionsError
			|| fallback
			|| message === false
			|| message instanceof Error
			|| signal?.aborted
			|| effectiveMilliseconds > maximumDelay
			? undefined
			: new TimeoutError(message ?? `Promise timed out after ${effectiveMilliseconds} milliseconds`);

		// Settles exactly the way the timer callback does, so a deadline that has already passed is indistinguishable from one that just ran out.
		const settleOnTimeout = () => {
			if (fallback) {
				try {
					resolve(fallback());
				} catch (error) {
					reject(error);
				}
			} else if (message === false) {
				resolve();
			} else {
				reject(message instanceof Error ? message : timeoutError);
			}

			// The input timed out even when a fallback takes over, and the readme promises `.cancel()` runs on timeout.
			cancelInput();
		};

		// `input` is a `PromiseLike`, so it may settle during the call to `then`. Anything that has to win over its outcome, an invalid option, an abort the caller already committed to, or a deadline that has already passed, is therefore decided before it is attached. Otherwise a synchronous thenable settles the wrapper first and buries both.
		try {
			if (optionsError) {
				reject(optionsError);
			} else if (signal?.aborted) {
				abort();
			} else if (effectiveMilliseconds <= 0) {
				// The shared deadline has already passed, so there is nothing left to wait for: the operation stops at once, at whichever stage it reached.
				settleOnTimeout();
			} else if (signal) {
				// A synchronous thenable can abort the signal and settle during the call to `then`, so attach the listener first to preserve their order. An `AbortSignal` does not replay the event to a listener added later.
				abortHandler = abort;
				signal.addEventListener('abort', abortHandler, {once: true});
			}
		} finally {
			// Use .then() instead of async IIFE to preserve stack traces. This also observes the input when it has already lost or the signal cannot take a listener, so its rejection cannot escape as an unhandled rejection that crashes the process and hides the real error. It has to be the only handler on the input, as an extra one costs the input's rejection its caller frames in the stack trace.
			// eslint-disable-next-line unicorn/prefer-then-catch
			promise.then(resolve, reject);
		}

		// A delay that `setTimeout` cannot represent never elapses, so there is nothing to time out. Without this, `setTimeout` silently clamps anything above 2 ** 31 - 1 to 1ms and the timeout fires at once. A deadline that has already passed was settled above, so it arms no timer either.
		if (optionsError || signal?.aborted || effectiveMilliseconds <= 0 || effectiveMilliseconds > maximumDelay) {
			return;
		}

		// `.call(undefined, ...)` is needed for custom timers to avoid context issues
		timer = customTimers.setTimeout.call(undefined, settleOnTimeout, effectiveMilliseconds);
	});

	const cancelablePromise = wrappedPromise.finally(() => {
		// The outcome is already decided, so a failing cleanup step must neither change it nor stop the other step: a `clearTimeout` that throws must not leave the abort listener attached.
		try {
			cancelablePromise.clear();
		} catch {
			// Ignored. The timer handle is deliberately left in place so an explicit `clear()` can still retry.
		}

		try {
			if (abortHandler) {
				signal.removeEventListener('abort', abortHandler);
			}
		} catch {
			// Ignored, for the same reason.
		}
	});

	cancelablePromise.clear = () => {
		// A timeout that never elapses creates no timer, and a custom `clearTimeout` is entitled to reject `undefined`.
		if (timer === undefined) {
			return;
		}

		// `.call(undefined, ...)` is needed for custom timers to avoid context issues
		customTimers.clearTimeout.call(undefined, timer);
		timer = undefined;
	};

	return cancelablePromise;
}
