/**
 * A payment-like map: a symbol-keyed struct holding an i128 amount beyond the
 * safe integer range, a vector and a boolean. A test keeps the two forms equal.
 */
export const exampleJson = `{
  "type": "map",
  "value": [
    {
      "key": { "type": "symbol", "value": "amount" },
      "val": { "type": "i128", "value": "170141183460469231731687303715884105727" }
    },
    {
      "key": { "type": "symbol", "value": "paid" },
      "val": { "type": "bool", "value": true }
    },
    {
      "key": { "type": "symbol", "value": "tags" },
      "val": {
        "type": "vec",
        "value": [
          { "type": "string", "value": "rent" },
          { "type": "u32", "value": 7 }
        ]
      }
    }
  ]
}`;

export const exampleBase64 =
  "AAAAEQAAAAEAAAADAAAADwAAAAZhbW91bnQAAAAAAAp/////////////////////AAAADwAAAARwYWlkAAAAAAAAAAEAAAAPAAAABHRhZ3MAAAAQAAAAAQAAAAIAAAAOAAAABHJlbnQAAAADAAAABw==";
