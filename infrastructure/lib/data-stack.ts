// Stateful data stack: the single NIGHTLINE DynamoDB table (design 4.2, 14.1, 14.3).
//
// Key and index attribute names must match backend/repositories/dynamo/table.py
// (PK/SK, GSI1PK/GSI1SK on BoardRoots, GSI2PK/GSI2SK on ThreadReplies, TTL `ttl`).
// The P1 ReportsByStatus GSI (GSI3PK/GSI3SK, backend/repositories/dynamo/moderation.py)
// is added only when `moderationEnabled` is true; otherwise the table is the P0 table.
// It is declared after the P0 indexes so their order in the template is unchanged.

import { CfnOutput, RemovalPolicy, Stack, type StackProps } from "aws-cdk-lib";
import { AttributeType, BillingMode, ProjectionType, Table, TableEncryption } from "aws-cdk-lib/aws-dynamodb";
import type { Construct } from "constructs";
import { type NightlineConfig, resourceName } from "./config.js";

export const TABLE_SCHEMA = {
  partitionKey: "PK",
  sortKey: "SK",
  ttlAttribute: "ttl",
  boardRoots: { indexName: "BoardRoots", partitionKey: "GSI1PK", sortKey: "GSI1SK" },
  threadReplies: { indexName: "ThreadReplies", partitionKey: "GSI2PK", sortKey: "GSI2SK" },
  /** P1, gated by moderationEnabled. */
  reportsByStatus: { indexName: "ReportsByStatus", partitionKey: "GSI3PK", sortKey: "GSI3SK" },
} as const;

/** Public post fields projected into BoardRoots and ThreadReplies (design 4.2). */
export const POST_INDEX_PROJECTION = [
  "postId", "boardId", "threadId", "userId", "handle", "title", "content", "createdAt", "updatedAt", "status",
] as const;

/** Report queue fields projected into ReportsByStatus; must match REPORTS_BY_STATUS_PROJECTION in the backend. */
export const REPORT_INDEX_PROJECTION = [
  "reportId", "postId", "boardId", "handle", "reason", "status", "createdAt", "reviewedAt", "version",
] as const;

export interface DataStackProps extends StackProps {
  readonly config: NightlineConfig;
}

export class DataStack extends Stack {
  /** Passed directly to later stacks as a construct reference (design 14.1). */
  readonly table: Table;
  readonly tableName: string;
  readonly tableArn: string;

  constructor(scope: Construct, id: string, props: DataStackProps) {
    const { config } = props;
    super(scope, id, {
      ...props,
      stackName: resourceName(config.env, "data"),
      env: { account: config.account, region: config.region },
      terminationProtection: config.terminationProtection,
      description: "NIGHTLINE data - single DynamoDB table",
    });

    const s = TABLE_SCHEMA;
    this.table = new Table(this, "MainTable", {
      tableName: resourceName(config.env, "main"),
      partitionKey: { name: s.partitionKey, type: AttributeType.STRING },
      sortKey: { name: s.sortKey, type: AttributeType.STRING },
      billingMode: BillingMode.PAY_PER_REQUEST,
      // DEFAULT = AWS-owned key: encrypted at rest with no KMS request charges.
      encryption: TableEncryption.DEFAULT,
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      deletionProtection: true,
      timeToLiveAttribute: s.ttlAttribute,
      removalPolicy: config.dataRemovalPolicy === "destroy" ? RemovalPolicy.DESTROY : RemovalPolicy.RETAIN,
    });

    for (const index of [s.boardRoots, s.threadReplies]) {
      this.table.addGlobalSecondaryIndex({
        indexName: index.indexName,
        partitionKey: { name: index.partitionKey, type: AttributeType.STRING },
        sortKey: { name: index.sortKey, type: AttributeType.STRING },
        projectionType: ProjectionType.INCLUDE,
        nonKeyAttributes: [...POST_INDEX_PROJECTION],
      });
    }
    if (config.moderationEnabled) {
      this.table.addGlobalSecondaryIndex({
        indexName: s.reportsByStatus.indexName,
        partitionKey: { name: s.reportsByStatus.partitionKey, type: AttributeType.STRING },
        sortKey: { name: s.reportsByStatus.sortKey, type: AttributeType.STRING },
        projectionType: ProjectionType.INCLUDE,
        nonKeyAttributes: [...REPORT_INDEX_PROJECTION],
      });
    }

    this.tableName = this.table.tableName;
    this.tableArn = this.table.tableArn;

    // Plain outputs for operators; no cross-stack exports (design 14.1).
    new CfnOutput(this, "TableName", { value: this.tableName, description: "Main table name" });
    new CfnOutput(this, "TableArn", { value: this.tableArn, description: "Main table ARN" });
  }
}
