import type { ColumnCategory } from "../../api/types";

/**
 * Category of a column from its DDL type text (`information_schema.COLUMNS.COLUMN_TYPE`, e.g. "bigint(20) unsigned").
 * Results carry `ResultColumn.category` from the server; this is for metadata, where only the type text is known.
 */
export function categoryOfColumnType(columnType: string): ColumnCategory {
  const t = columnType.trim().toLowerCase();
  const base = /^[a-z0-9_]+/.exec(t)?.[0] ?? "";
  switch (base) {
    case "tinyint": case "smallint": case "mediumint": case "int": case "integer": case "bigint":
    case "decimal": case "dec": case "numeric": case "fixed": case "float": case "double": case "real":
      return "number";
    case "date": case "datetime": case "timestamp": case "time": case "year":
      return "datetime";
    case "binary": case "varbinary": case "tinyblob": case "blob": case "mediumblob": case "longblob": case "bit":
    case "geometry": case "point": case "linestring": case "polygon": case "multipoint": case "multilinestring":
    case "multipolygon": case "geometrycollection": case "geomcollection": case "vector":
      return "binary";
    case "json":
      return "json";
    case "char": case "varchar": case "tinytext": case "text": case "mediumtext": case "longtext": case "enum": case "set":
      return "text";
    default:
      return "other";
  }
}
