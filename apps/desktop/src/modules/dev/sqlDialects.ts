import { SQLDialect } from "@codemirror/lang-sql";

/**
 * ClickHouse 专用 SQL 方言（替代回退 StandardSQL）：
 * - 关键字补齐 `PREWHERE` / `FINAL` / `SAMPLE` / `SETTINGS` / `FORMAT` / `ENGINE` / `TTL` / `CODEC` 等；
 * - 类型与常用聚合/日期函数用于语法高亮与关键字补全；
 * - 支持反斜杠转义、`#` 行注释、双引号与反引号标识符。
 */
const STANDARD_SQL_KEYWORDS =
  "absolute action add after all allocate alter and any are as asc assertion at authorization before begin between both breadth by call cascade cascaded case cast catalog check close collate collation column commit condition connect connection constraint constraints constructor continue corresponding count create cross cube current current_date current_default_transform_group current_transform_group_for_type current_path current_role current_time current_timestamp current_user cursor cycle data day deallocate declare default deferrable deferred delete depth deref desc describe descriptor deterministic diagnostics disconnect distinct do domain drop dynamic each else elseif end end-exec equals escape except exception exec execute exists exit external fetch first for foreign found from free full function general get global go goto grant group grouping handle having hold hour identity if immediate in indicator initially inner inout input insert intersect into is isolation join key language last lateral leading leave left level like limit local localtime localtimestamp locator loop map match method minute modifies module month names natural nesting new next no none not of old on only open option or order ordinality out outer output overlaps pad parameter partial path prepare preserve primary prior privileges procedure public read reads recursive redo ref references referencing relative release repeat resignal restrict result return returns revoke right role rollback rollup routine row rows savepoint schema scroll search second section select session session_user set sets signal similar size some space specific specifictype sql sqlexception sqlstate sqlwarning start state static system_user table temporary then timezone_hour timezone_minute to trailing transaction translation treat trigger under undo union unique unnest until update usage user using value values view when whenever where while with without work write year zone";

export const ClickHouseSQL: SQLDialect = SQLDialect.define({
  keywords: `${STANDARD_SQL_KEYWORDS} array join prewhere final sample settings format engine ttl materialized alias codec lowcardinality aggregatefunction totals global ilike regexp attach detach optimize mutation dictionary live buffer distributed replicated`,
  builtin:
    "count sum avg min max uniq uniqexact unicombined uniuniquecount uniqexactif argmax argmin grouparray groupuniqarray arrayjoin arraymap arrayfilter arrayexists arraysum arrayconcat has indexof splitbychar splitbystring lower upper lowerutf8 upperutf8 length lengthutf8 empty notempty tostring toint8 toint16 toint32 toint64 touint8 touint16 touint32 touint64 tofloat32 tofloat64 todecimal64 todate todatetime todateornull todatetimeornull parsedatetimebesteffort formatdatetime now today yesterday adddays addhours datediff date_trunc tostartofday tostartofhour tostartofinterval coalesce if ifnull nullif multiif jsonextractstring jsonextractint jsonextractraw jsonhas tojsonstring tuple map arraymatch quantile quantiles median stddevpop varpop cityhash64 siphash64 formatreadablesize formatreadablequantity",
  types:
    "uint8 uint16 uint32 uint64 uint128 uint256 int8 int16 int32 int64 int128 int256 float32 float64 decimal decimal32 decimal64 decimal128 decimal256 string fixedstring uuid date date32 datetime datetime32 datetime64 enum8 enum16 array tuple map nested nullable lowcardinality aggregatefunction simpleaggregatefunction nothing ipv4 ipv6 bool point ring polygon multipolygon",
  backslashEscapes: true,
  hashComments: true,
  identifierQuotes: "\"`",
});
