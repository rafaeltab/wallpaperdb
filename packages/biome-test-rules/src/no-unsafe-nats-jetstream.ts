import {
	type AnyJsAstNode,
	type AnyJsExpression,
	type AnyJsObjectMember,
	type JsCallExpression,
	type JsObjectExpression,
	type JsPropertyObjectMember,
	type JsShorthandPropertyObjectMember,
	ast,
	defineRule,
	registerDiagnostic,
} from "@biomejs/runtime/plugin";
import {
	identifierExpressionName,
	memberTargetAndProperty,
	staticMemberPropertyName,
	unquoteStringToken,
	unwrapExpression,
} from "./ast-helpers.ts";
import { isBackendApplicationSource } from "./backend-effect-scope.ts";

const RULE_NAME = "noUnsafeNatsJetstream";

const FORBIDDEN_ACK_POLICIES = new Set(["None", "All"]);
const FORBIDDEN_ACK_POLICY_STRINGS = new Set(["none", "all"]);
const FORBIDDEN_RETENTION_POLICIES = new Set([
	"Interest",
	"Workqueue",
	"WorkQueue",
]);
const FORBIDDEN_RETENTION_POLICY_STRINGS = new Set(["interest", "workqueue"]);

const CONSUMER_CONFIG_KEYS = new Set([
	"durable_name",
	"ack_policy",
	"ack_wait",
	"filter_subject",
	"filter_subjects",
	"deliver_policy",
	"deliver_subject",
	"deliver_group",
	"max_ack_pending",
	"max_deliver",
	"max_waiting",
	"max_batch",
	"max_expires",
	"max_bytes",
	"replay_policy",
	"inactive_threshold",
	"opt_start_seq",
	"opt_start_time",
	"headers_only",
	"mem_storage",
	"flow_control",
	"idle_heartbeat",
	"ordered_consumer",
	"num_replicas",
	"rate_limit_bps",
	"sample_freq",
	"pause_until",
	"priority_policy",
	"priority_groups",
]);

const CONSUMER_METHODS = new Set(["get", "add", "update"]);

const ORDERED_CONSUMER_MESSAGE = `${RULE_NAME}: Ordered consumers are ephemeral and unacknowledged, so they must not be used for backend business processing. Use a durable pull consumer with \`AckPolicy.Explicit\` instead, or—only for a verified non-business exception—add a narrow \`// biome-ignore lint/plugin/${RULE_NAME}: <reason>\` suppression.`;

const ACK_POLICY_MESSAGE = `${RULE_NAME}: JetStream consumers must use \`AckPolicy.Explicit\` instead of \`AckPolicy.None\` or \`AckPolicy.All\` so every delivery is explicitly acknowledged after completion or durable acceptance.`;

const BARE_NAK_MESSAGE = `${RULE_NAME}: Bare \`.nak()\` redelivers immediately without backoff. Pass an explicit delay (\`message.nak(delayMs)\`) for retries, or—only for an intentional immediate handoff such as shutdown—add a narrow \`// biome-ignore lint/plugin/${RULE_NAME}: <reason>\` suppression.`;

const CONSUMER_BACKOFF_MESSAGE = `${RULE_NAME}: Do not configure consumer \`backoff\` in JetStream consumer configs; \`backoff\` only governs acknowledgement timeouts. Use \`message.nak(delayMs)\` for delayed retries instead.`;

const MAX_DELIVER_MESSAGE = `${RULE_NAME}: Do not set a finite \`max_deliver\` limit on JetStream consumers because exhausted messages stop silently without a dead-letter queue. Omit \`max_deliver\` (or set \`max_deliver: -1\`), count deliveries in the handler, and quarantine exhausted messages explicitly.`;

const TERM_CALL_MESSAGE = `${RULE_NAME}: Do not call \`.term()\` on NATS messages because terminating a message drops it without a dead-letter queue. Publish to a durable quarantine stream and confirm its \`PubAck\` before calling \`.ack()\`.`;

const RETENTION_POLICY_MESSAGE = `${RULE_NAME}: Do not use \`RetentionPolicy.Interest\` or \`RetentionPolicy.Workqueue\` on streams that may need replay or independent fan-out. Use \`RetentionPolicy.Limits\`, or—only for a legitimate non-replayable stream—add a narrow \`// biome-ignore lint/plugin/${RULE_NAME}: <reason>\` suppression.`;

function stringLiteralValue(expression: AnyJsExpression | undefined) {
	const unwrapped = unwrapExpression(expression);
	if (unwrapped?.kind !== "JS_STRING_LITERAL_EXPRESSION") return undefined;
	return unquoteStringToken(unwrapped.valueToken);
}

function objectMemberKey(member: AnyJsObjectMember) {
	if (member.kind === "JS_SHORTHAND_PROPERTY_OBJECT_MEMBER") {
		return member.name?.valueToken;
	}
	if (member.kind !== "JS_PROPERTY_OBJECT_MEMBER") return undefined;
	if (member.name?.kind === "JS_LITERAL_MEMBER_NAME") {
		return unquoteStringToken(member.name.value) ?? member.name.value;
	}
	if (member.name?.kind === "JS_COMPUTED_MEMBER_NAME") {
		return stringLiteralValue(member.name.expression);
	}
	return undefined;
}

function isBooleanTrue(expression: AnyJsExpression | undefined) {
	const unwrapped = unwrapExpression(expression);
	return (
		unwrapped?.kind === "JS_BOOLEAN_LITERAL_EXPRESSION" &&
		unwrapped.valueToken === "true"
	);
}

function isNegativeOne(expression: AnyJsExpression | undefined) {
	const unwrapped = unwrapExpression(expression);
	if (
		unwrapped?.kind !== "JS_UNARY_EXPRESSION" ||
		unwrapped.operatorToken !== "-"
	) {
		return false;
	}
	const arg = unwrapExpression(unwrapped.argument);
	return (
		arg?.kind === "JS_NUMBER_LITERAL_EXPRESSION" && arg.valueToken === "1"
	);
}

function enclosingObjectExpression(
	member: JsPropertyObjectMember | JsShorthandPropertyObjectMember,
): JsObjectExpression | undefined {
	let current: AnyJsAstNode | undefined = member.parent;
	for (let step = 0; step < 3 && current; step++) {
		if (current.kind === "JS_OBJECT_EXPRESSION") return current;
		current = current.parent;
	}
	return undefined;
}

function enclosingCallExpression(
	object: JsObjectExpression,
): JsCallExpression | undefined {
	let current: AnyJsAstNode | undefined = object.parent;
	for (let step = 0; step < 6 && current; step++) {
		if (
			current.kind === "JS_PARENTHESIZED_EXPRESSION" ||
			current.kind === "TS_SATISFIES_EXPRESSION" ||
			current.kind === "TS_AS_EXPRESSION" ||
			current.kind === "JS_CALL_ARGUMENT_LIST" ||
			current.kind === "JS_CALL_ARGUMENTS"
		) {
			current = current.parent;
			continue;
		}
		if (current.kind === "JS_CALL_EXPRESSION") return current;
		return undefined;
	}
	return undefined;
}

function isJetstreamConsumerCall(call: JsCallExpression) {
	const callee = unwrapExpression(call.callee);
	if (!callee) return false;
	if (identifierExpressionName(callee) === "consumerOpts") return true;
	const method = staticMemberPropertyName(callee);
	if (
		!method ||
		(callee.kind !== "JS_STATIC_MEMBER_EXPRESSION" &&
			callee.kind !== "JS_COMPUTED_MEMBER_EXPRESSION")
	) {
		return false;
	}
	const target = unwrapExpression(callee.object);
	if (CONSUMER_METHODS.has(method)) {
		return (
			identifierExpressionName(target) === "consumers" ||
			staticMemberPropertyName(target) === "consumers"
		);
	}
	if (method === "subscribe") {
		const targetName =
			identifierExpressionName(target) ?? staticMemberPropertyName(target);
		return targetName === "js" || targetName === "jetstream";
	}
	return false;
}

function isJetstreamConsumerConfig(
	member: JsPropertyObjectMember | JsShorthandPropertyObjectMember,
) {
	const object = enclosingObjectExpression(member);
	if (!object) return false;
	for (const sibling of object.members) {
		if (sibling === member) continue;
		const siblingKey = objectMemberKey(sibling);
		if (siblingKey && CONSUMER_CONFIG_KEYS.has(siblingKey)) return true;
	}
	const call = enclosingCallExpression(object);
	return call !== undefined && isJetstreamConsumerCall(call);
}

function orderedMemberMessage(
	node: JsPropertyObjectMember | JsShorthandPropertyObjectMember,
	key: string,
): string | undefined {
	if (node.kind !== "JS_PROPERTY_OBJECT_MEMBER" || !isBooleanTrue(node.value)) {
		return undefined;
	}
	if (key === "ordered_consumer") return ORDERED_CONSUMER_MESSAGE;
	if (key === "ordered" && isJetstreamConsumerConfig(node)) {
		return ORDERED_CONSUMER_MESSAGE;
	}
	return undefined;
}

function propertyMemberMessage(
	node: JsPropertyObjectMember | JsShorthandPropertyObjectMember,
	key: string,
): string | undefined {
	if (key === "ordered_consumer" || key === "ordered") {
		return orderedMemberMessage(node, key);
	}
	if (key === "backoff") {
		return isJetstreamConsumerConfig(node)
			? CONSUMER_BACKOFF_MESSAGE
			: undefined;
	}
	if (key === "max_deliver") {
		const isUnlimited =
			node.kind === "JS_PROPERTY_OBJECT_MEMBER" && isNegativeOne(node.value);
		return isUnlimited ? undefined : MAX_DELIVER_MESSAGE;
	}
	return literalPolicyMessage(node, key);
}

function literalPolicyMessage(
	node: JsPropertyObjectMember | JsShorthandPropertyObjectMember,
	key: string,
): string | undefined {
	if (node.kind !== "JS_PROPERTY_OBJECT_MEMBER") return undefined;
	const value = stringLiteralValue(node.value);
	if (value === undefined) return undefined;
	if (key === "ack_policy" && FORBIDDEN_ACK_POLICY_STRINGS.has(value)) {
		return ACK_POLICY_MESSAGE;
	}
	if (key === "retention" && FORBIDDEN_RETENTION_POLICY_STRINGS.has(value)) {
		return RETENTION_POLICY_MESSAGE;
	}
	return undefined;
}

function memberPolicyMessage(node: AnyJsAstNode): string | undefined {
	const match = memberTargetAndProperty(node);
	if (!match) return undefined;
	if (
		match.object === "AckPolicy" &&
		FORBIDDEN_ACK_POLICIES.has(match.property)
	) {
		return ACK_POLICY_MESSAGE;
	}
	if (
		match.object === "RetentionPolicy" &&
		FORBIDDEN_RETENTION_POLICIES.has(match.property)
	) {
		return RETENTION_POLICY_MESSAGE;
	}
	return undefined;
}

function isConsumersTarget(callee: AnyJsExpression) {
	if (
		callee.kind !== "JS_STATIC_MEMBER_EXPRESSION" &&
		callee.kind !== "JS_COMPUTED_MEMBER_EXPRESSION"
	) {
		return false;
	}
	const target = unwrapExpression(callee.object);
	return (
		identifierExpressionName(target) === "consumers" ||
		staticMemberPropertyName(target) === "consumers"
	);
}

function isOrderedConsumerCall(node: JsCallExpression, method: string) {
	const callee = unwrapExpression(node.callee);
	if (!callee) return false;
	if (method === "orderedConsumer") return true;
	if (!isConsumersTarget(callee)) return false;
	if (method === "ordered") return true;
	if (method !== "get") return false;
	const args = node.arguments?.args ?? [];
	if (args.length === 1) return true;
	const second = args[1];
	return (
		second !== undefined &&
		second.kind !== "JS_SPREAD" &&
		unwrapExpression(second)?.kind === "JS_OBJECT_EXPRESSION"
	);
}

function callMessage(node: JsCallExpression): string | undefined {
	const method = staticMemberPropertyName(unwrapExpression(node.callee));
	if (!method) return undefined;
	if (method === "nak" && (node.arguments?.args.length ?? 0) === 0) {
		return BARE_NAK_MESSAGE;
	}
	if (method === "term") return TERM_CALL_MESSAGE;
	if (isOrderedConsumerCall(node, method)) return ORDERED_CONSUMER_MESSAGE;
	return undefined;
}

function diagnosticForNode(
	node:
		| JsPropertyObjectMember
		| JsShorthandPropertyObjectMember
		| JsCallExpression
		| AnyJsAstNode,
): string | undefined {
	if (
		node.kind === "JS_PROPERTY_OBJECT_MEMBER" ||
		node.kind === "JS_SHORTHAND_PROPERTY_OBJECT_MEMBER"
	) {
		const key = objectMemberKey(node);
		return key ? propertyMemberMessage(node, key) : undefined;
	}
	if (node.kind === "JS_CALL_EXPRESSION") {
		return callMessage(node);
	}
	return memberPolicyMessage(node);
}

export const noUnsafeNatsJetstream = defineRule({
	query: ast(
		"JS_PROPERTY_OBJECT_MEMBER",
		"JS_SHORTHAND_PROPERTY_OBJECT_MEMBER",
		"JS_STATIC_MEMBER_EXPRESSION",
		"JS_COMPUTED_MEMBER_EXPRESSION",
		"JS_CALL_EXPRESSION",
	),
	run(node, context) {
		if (!isBackendApplicationSource(context.filePath)) return;
		const message = diagnosticForNode(node);
		if (message) registerDiagnostic(node, "error", message);
	},
});
