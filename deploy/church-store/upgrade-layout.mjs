import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import assert from "node:assert/strict";
import { createConnection } from "mysql2/promise";
import { S3Client, PutObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

assert.equal(process.env.GITHUB_REF, "refs/heads/main");
assert.equal(process.env.GITHUB_ACTIONS, "true");
assert.equal(process.env.AWS_REGION, "us-east-2");
const [dir, bucket, prefix] = process.argv.slice(2);
const aws = (...args) => execFileSync("aws", args, { encoding: "utf8" }).trim();
const db = await createConnection(
  aws(
    "ssm",
    "get-parameter",
    "--name",
    "/demo/membershipApi/connectionString",
    "--with-decryption",
    "--query",
    "Parameter.Value",
    "--output",
    "text",
  ),
);
const names = ["churchCustomizations", "customFieldValues", "customFields"];
try {
  const [columns] = await db.query(
    `select table_name as tbl, column_name as name, data_type as kind,
      is_nullable='NO' as required, column_key='PRI' as pk, column_default as def
      from information_schema.columns where table_schema=database() and table_name in (?)
      order by table_name,ordinal_position`,
    [names],
  );
  const [indexes] = await db.query(
    `select table_name as tbl, 1-non_unique as isUnique,
      group_concat(column_name order by seq_in_index) as cols from information_schema.statistics
      where table_schema=database() and table_name in (?) and index_name!='PRIMARY' group by table_name,index_name,non_unique`,
    [names],
  );
  const layout = names.map((name) => ({
    name,
    module: "membership",
    columns: columns.filter((c) => c.tbl === name),
    indexes: indexes
      .filter((i) => i.tbl === name && i.cols)
      .map((i) => ({
        unique: Boolean(i.isUnique),
        columns: i.cols.split(","),
      })),
  }));
  for (const t of layout)
    assert.ok(t.columns.some((c) => c.name === "churchId") && t.columns.some((c) => c.name === "id" && c.pk));
  const [churches] = await db.query("select churchId from demoChurchStorage where engine IN ('sqlite','sqlite2')");
  let pending = 0;
  for (const { churchId: church } of churches) {
    assert.match(church, /^[A-Za-z0-9_-]{11}$/);
    const probe = (sql) => {
      const data = { op: "query", church, module: "membership", sql, args: [] };
      aws(
        "lambda",
        "invoke",
        "--function-name",
        "api-demo-church-store",
        "--cli-binary-format",
        "raw-in-base64-out",
        "--payload",
        JSON.stringify(data),
        dir + "/response.json",
      );
      const result = JSON.parse(readFileSync(dir + "/response.json", "utf8"));
      if (result.ok) assert.equal(result.church, church);
      else assert.equal(result.code, "SQLITE_ERROR");
      return result.ok;
    };
    assert.ok(probe("select churchId from people limit 0"));
    if (
      !probe(
        "select p.disablePrivateMessages,q.showIf,c.id,v.id,f.id from people p,questions q,churchCustomizations c,customFieldValues v,customFields f limit 0",
      )
    )
      pending++;
  }
  console.log("Checked", churches.length, "demo SQLite assignments,", pending, "need an upgrade");
  if (!bucket) assert.equal(pending, 0);
  else if (pending) {
    writeFileSync(dir + "/layout.json", JSON.stringify(layout));
    const s3 = new S3Client({
      region: "us-east-2",
      requestChecksumCalculation: "WHEN_REQUIRED",
    });
    for (const key of ["ready", "done"]) {
      const url = await getSignedUrl(s3, new PutObjectCommand({ Bucket: bucket, Key: prefix + "/" + key }), {
        expiresIn: 1800,
      });
      console.log("::add-mask::" + url);
      writeFileSync(dir + "/" + key, url);
    }
  }
} finally {
  await db.end();
}
