import { NodeApiError, NodeOperationError, type INode } from 'n8n-workflow';

/** Attach the node and the input item, so that the editor shows where a run failed. */
export function nodeError(
	node: INode,
	error: unknown,
	itemIndex?: number,
): NodeApiError | NodeOperationError {
	if (error instanceof NodeApiError || error instanceof NodeOperationError) {
		error.context.itemIndex ??= itemIndex;
		return error;
	}
	return new NodeOperationError(node, error as Error, { itemIndex });
}

/** The HTTP status of a failed CalDAV request, or an empty string. */
export function httpStatus(error: unknown): string {
	return String((error as { httpCode?: string | null } | undefined)?.httpCode ?? '');
}
