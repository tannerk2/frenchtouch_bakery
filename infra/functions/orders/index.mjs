import { ConditionalCheckFailedException, DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient, PutCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb'
import { createHandler } from './app.mjs'

// The AWS SDK comes with the Lambda Node.js runtime, so this function needs no bundling or packages.
const client = DynamoDBDocumentClient.from(new DynamoDBClient({}), { marshallOptions: { removeUndefinedValues: true } })
const TableName = process.env.TABLE_NAME

// Returns false instead of throwing when a write's condition isn't met.
async function conditional(command) {
  try {
    return await client.send(command)
  } catch (error) {
    if (error instanceof ConditionalCheckFailedException) return null
    throw error
  }
}

const db = {
  // One counter per UTC day caps how many orders can arrive, so a bot can't flood the admin.
  async countOrder(day, limit) {
    const result = await conditional(
      new UpdateCommand({
        TableName,
        Key: { pk: 'DAILY', sk: day },
        UpdateExpression: 'ADD #count :one SET expiresAt = :expires',
        ConditionExpression: 'attribute_not_exists(#count) OR #count < :limit',
        ExpressionAttributeNames: { '#count': 'count' },
        ExpressionAttributeValues: {
          ':one': 1,
          ':limit': limit,
          ':expires': Math.floor(Date.now() / 1000) + 7 * 24 * 60 * 60,
        },
      }),
    )
    return result !== null
  },

  async putOrder(order) {
    const result = await conditional(
      new PutCommand({ TableName, Item: order, ConditionExpression: 'attribute_not_exists(pk)' }),
    )
    return result !== null
  },

  async setEmailStatus(ref, emailStatus, detail) {
    const result = await conditional(
      new UpdateCommand({
        TableName,
        Key: { pk: 'ORDER', sk: ref },
        UpdateExpression: 'SET emailStatus = :status, emailDetail = :detail',
        ConditionExpression: 'attribute_exists(pk) AND emailStatus = :pending',
        ExpressionAttributeValues: { ':status': emailStatus, ':detail': detail, ':pending': 'pending' },
      }),
    )
    return result !== null
  },

  async listOrders() {
    const orders = []
    let ExclusiveStartKey
    do {
      const page = await client.send(
        new QueryCommand({
          TableName,
          KeyConditionExpression: 'pk = :pk',
          ExpressionAttributeValues: { ':pk': 'ORDER' },
          ScanIndexForward: false,
          ExclusiveStartKey,
        }),
      )
      orders.push(...(page.Items ?? []))
      ExclusiveStartKey = page.LastEvaluatedKey
    } while (ExclusiveStartKey)
    return orders
  },

  async setStatus(ref, status, at) {
    const result = await conditional(
      new UpdateCommand({
        TableName,
        Key: { pk: 'ORDER', sk: ref },
        UpdateExpression: 'SET #status = :status, statusChangedAt = :at',
        ConditionExpression: 'attribute_exists(pk)',
        ExpressionAttributeNames: { '#status': 'status' },
        ExpressionAttributeValues: { ':status': status, ':at': at },
        ReturnValues: 'ALL_NEW',
      }),
    )
    return result?.Attributes ?? null
  },
}

export const handler = createHandler({ db, dailyLimit: Number(process.env.DAILY_LIMIT) || 60 })
