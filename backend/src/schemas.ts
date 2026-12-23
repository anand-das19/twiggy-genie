import type { ValidateFunction } from "ajv";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import schemas from "../../contracts/schemas.json";

export type SchemaName = keyof typeof schemas.$defs;

const schemaKey = "twiggy-genie-shared-schemas";
// ChatTurn uses required in conditional branches for fields declared in the parent.
const ajv = new Ajv2020({ strict: true, strictRequired: false });
addFormats(ajv);
ajv.addSchema(schemas, schemaKey);

const validators = new Map<string, ValidateFunction>();
for (const name of Object.keys(schemas.$defs)) {
  const validate = ajv.getSchema(`${schemaKey}#/$defs/${name}`);
  if (!validate) {
    throw new Error(`Missing shared schema: ${name}`);
  }
  validators.set(name, validate);
}

export function getValidator(name: SchemaName): ValidateFunction {
  const validate = validators.get(name);
  if (!validate) {
    throw new Error(`Unknown shared schema: ${name}`);
  }
  return validate;
}
