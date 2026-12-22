import { RDSData } from "@aws-sdk/client-rds-data"

import { dataApiDriver } from "../../../src/drivers/aws-data-api.ts"

dataApiDriver(new RDSData({}), {
  resourceArn: "arn:aws:rds:eu-west-1:123456789012:cluster:app",
  secretArn: "arn:aws:secretsmanager:eu-west-1:123456789012:secret:app",
  database: "app",
})
