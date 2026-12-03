// Stateful data stack: the single NIGHTLINE DynamoDB table (design 4.2, 14.1, 14.3).
//
// Key and index attribute names must match backend/repositories/dynamo/table.py
// (PK/SK, GSI1PK/GSI1SK on BoardRoots, GSI2PK/GSI2SK on ThreadReplies, TTL `ttl`).
// The P1 ReportsByStatus GSI is intentionally absent from P0; task 20.3 adds it.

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
} as const;

/** Public post fields projected into BoardRoots and ThreadReplies (design 4.2). */
export const POST_INDEX_PROJECTION = [
  "postId", "boardId", "threadId", "userId", "handle", "title", "content", "createdAt", "updatedAt", "status",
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

    this.tableName = this.table.tableName;
    this.tableArn = this.table.tableArn;

    // Plain outputs for operators; no cross-stack exports (design 14.1).
    new CfnOutput(this, "TableName", { value: this.tableName, description: "Main table name" });
    new CfnOutput(this, "TableArn", { value: this.tableArn, description: "Main table ARN" });
  }
}
