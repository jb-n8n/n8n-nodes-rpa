import type {
  AINodeConnectionType, ContextType, ExecuteWorkflowData, IBinaryData, IContextObject, ICredentialDataDecryptedObject, IDataObject, IExecuteWorkflowInfo, INode,
  INodeExecutionData, IWorkflowSettings, NodeConnectionType, NodeExecutionHint, NodeTypeAndVersion, WorkflowExecuteMode,
} from 'n8n-workflow';

/**
 * The part of n8n's IExecuteFunctions the Run and Approve operations use. IExecuteFunctions is assignable to it
 * (checked in test/node.test.ts), so the node passes `this`, and tests pass a small typed stub.
 */
export interface NodeContext {
  getInputData(): INodeExecutionData[];
  getNodeParameter(parameterName: string, itemIndex: number, fallbackValue?: unknown): unknown;
  getCredentials(type: string, itemIndex?: number): Promise<ICredentialDataDecryptedObject>;
  getNode(): INode;
  getWorkflowStaticData(type: string): IDataObject;
  /** n8n's per-execution context data ('flow': shared by every node of this execution). Never persisted across executions. */
  getContext(type: ContextType): IContextObject;
  getInputConnectionData(connectionType: AINodeConnectionType, itemIndex: number): Promise<unknown>;
  getParentNodes(nodeName: string, options?: { connectionType?: NodeConnectionType; depth?: number }): NodeTypeAndVersion[];
  getExecutionCancelSignal(): AbortSignal | undefined;
  continueOnFail(): boolean;
  /** How this execution started: 'manual' is a test run (the editor, a form's test URL, the MCP's test_workflow). */
  getMode(): WorkflowExecuteMode;
  /** The workflow's settings: Sign Steps reads availableInMCP (optional so small test stubs may leave it out; n8n has it). */
  getWorkflowSettings?(): IWorkflowSettings;
  getExecutionId(): string;
  /** n8n's instance id: a key-pair approval is bound to it (Sign Steps signs it, Run Steps checks it). */
  getInstanceId(): string;
  /** Hints n8n shows with the node's output in the execution (Run Steps: an RPA Step Signing credential it does not use). */
  addExecutionHints(...hints: NodeExecutionHint[]): void;
  /** The workflow's id (n8n always has it; optional so small test stubs may leave it out). Keys a failed repair's record. */
  getWorkflow?(): { id?: string };
  /** Evaluates an n8n expression (`{{ … }}`) for one item: Sign Steps reads who signed in on the approval form page. */
  evaluateExpression(expression: string, itemIndex: number): unknown;
  /** Runs another workflow and waits for its output (Run Steps → One-Time Code Workflow). */
  executeWorkflow(workflowInfo: IExecuteWorkflowInfo, inputData?: INodeExecutionData[]): Promise<ExecuteWorkflowData>;
  helpers: {
    prepareBinaryData(binaryData: Buffer, filePath?: string, mimeType?: string): Promise<IBinaryData>;
    /** The input item's binary under the property name, or n8n's error when it has none. */
    assertBinaryData(itemIndex: number, propertyName: string): IBinaryData;
    /** The whole input binary (read from the binary data store when it lives there). */
    getBinaryDataBuffer(itemIndex: number, propertyName: string): Promise<Buffer>;
    /** A stored binary's size, without reading it. */
    getBinaryMetadata(binaryDataId: string): Promise<{ fileName?: string; mimeType?: string; fileSize: number }>;
  };
}
