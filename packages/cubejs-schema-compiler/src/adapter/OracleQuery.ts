import { QueryAlias, parseSqlInterval } from '@cubejs-backend/shared';
import { BaseQuery } from './BaseQuery';
import { BaseFilter } from './BaseFilter';
import type { QueryFilterTreeItem } from './QueryTypes';
import { UserError } from '../compiler/UserError';
import type { BaseDimension } from './BaseDimension';
import type { BaseTimeDimension } from './BaseTimeDimension';

const GRANULARITY_VALUE: Record<string, string> = {
  day: 'DD',
  week: 'IW',
  hour: 'HH24',
  minute: 'mm',
  second: 'ss',
  month: 'MM',
  quarter: 'Q',
  year: 'YYYY'
};

class OracleFilter extends BaseFilter {
  // A time value would be read with the session date format, which stops at the day, so it is
  // parsed the way date ranges are
  public castParameter() {
    if (!this.measure && this.definition().type === 'time' && this.dateFieldType() !== 'string') {
      return this.query.timeStampCast('?');
    }
    return ':"?"';
  }

  /**
   * "ILIKE" is not supported
   */
  public likeIgnoreCase(column: string, not: boolean, param: unknown, type: string) {
    const p = (!type || type === 'contains' || type === 'ends') ? '\'%\' || ' : '';
    const s = (!type || type === 'contains' || type === 'starts') ? ' || \'%\'' : '';
    return `${column}${not ? ' NOT' : ''} LIKE ${p}${this.allocateParam(param)}${s} ESCAPE '\\'`;
  }
}

export class OracleQuery extends BaseQuery {
  /**
   * "LIMIT" on Oracle is illegal
   * TODO replace with limitOffsetClause override
   */
  public groupByDimensionLimit() {
    // `rowLimit: 0` is a valid limit that returns no rows, so it must not fall back to the
    // default below the way a truthy check would. The null check is loose, unlike
    // MssqlQuery#topLimit: sub-queries built by newSubQuery() for multiplied measures carry
    // no rowLimit at all, and capping those at 10000 silently truncates the outer result.
    const rowLimit = this.parsedRowLimit() ?? 10000;
    const limitClause = this.rowLimit == null ? '' : ` FETCH NEXT ${rowLimit} ROWS ONLY`;
    const offsetClause = this.offset ? ` OFFSET ${parseInt(this.offset, 10)} ROWS` : '';
    return `${offsetClause}${limitClause}`;
  }

  /**
   * "AS" for table aliasing on Oracle it's illegal
   */
  public get asSyntaxTable() {
    return '';
  }

  public get asSyntaxJoin() {
    return this.asSyntaxTable;
  }

  /**
   * Oracle doesn't support group by index,
   * using forSelect dimensions for grouping
   */
  public groupByClause() {
    if (this.ungrouped) {
      return '';
    }

    // Only include dimensions that have select columns
    // Time dimensions without granularity return null from selectColumns()
    const dimensions = this.forSelect().filter((item: any) => (
      !!item.dimension && item.selectColumns && item.selectColumns()
    )) as BaseDimension[];
    if (!dimensions.length) {
      return '';
    }

    return ` GROUP BY ${dimensions.map(item => item.dimensionSql()).join(', ')}`;
  }

  /**
   * Overrides `BaseQuery#aggregateSubQueryGroupByClause` method and returns
   * `GROUP BY` clause for the "aggregating on top of sub-queries" use cases.
   * Oracle doesn't support GROUP BY with ordinal indices, and the default
   * groupByClause() re-evaluates dimensionSql() which references table aliases
   * from the inner "keys" subquery scope. This override correctly references
   * the projected column aliases from the "keys" subquery.
   * @returns {string}
   * @override
   */
  public aggregateSubQueryGroupByClause(): string {
    const dimensionColumns = this.dimensionColumns(this.escapeColumnName(QueryAlias.AGG_SUB_QUERY_KEYS));
    return dimensionColumns.length ? ` GROUP BY ${dimensionColumns.join(', ')}` : '';
  }

  public convertTz(field: string) {
    /**
     * TODO: add offset timezone
     */
    return field;
  }

  public dateTimeCast(value: string) {
    // Use timezone-aware parsing for ISO 8601 with milliseconds and trailing 'Z', then cast to DATE
    // to preserve index-friendly comparisons against DATE columns.
    return `CAST(TO_TIMESTAMP_TZ(:"${value}", 'YYYY-MM-DD"T"HH24:MI:SS.FF"Z"') AS DATE)`;
  }

  // A DATE parameter leaves a DATE column as it is, so its index applies; against TIMESTAMP WITH TIME ZONE
  // Oracle converts the column instead. The exclusive upper bound of the ranges keeps the fraction of a
  // TIMESTAMP column's last second that the DATE drops.
  public timeStampCast(value: string) {
    return this.dateTimeCast(value);
  }

  public timeRangeFilter(dimensionSql: string, fromTimeStampParam: string, toTimeStampParam: string) {
    return `${dimensionSql} >= ${fromTimeStampParam} AND ${dimensionSql} < ${toTimeStampParam} + INTERVAL '1' SECOND`;
  }

  public timeNotInRangeFilter(dimensionSql: string, fromTimeStampParam: string, toTimeStampParam: string) {
    return `${dimensionSql} < ${fromTimeStampParam} OR ${dimensionSql} >= ${toTimeStampParam} + INTERVAL '1' SECOND`;
  }

  public timeStampParam(timeDimension: BaseTimeDimension) {
    return timeDimension.dateFieldType() === 'string' ? ':"?"' : this.timeStampCast('?');
  }

  public timeGroupedColumn(granularity: string | null | undefined, dimension: string) {
    if (!granularity) {
      return dimension;
    }
    // TRUNC has no second-level format model (ORA-01899), so cast instead.
    if (granularity === 'second') {
      return `CAST(${dimension} AS DATE)`;
    }

    return `TRUNC(${dimension}, '${GRANULARITY_VALUE[granularity]}')`;
  }

  /**
   * Oracle uses ADD_MONTHS for year/month/quarter intervals
   * and NUMTODSINTERVAL for week/day/hour/minute/second intervals
   */
  public addInterval(date: string, interval: string): string {
    const intervalParsed = parseSqlInterval(interval);
    let res = date;

    // Handle year/month/quarter using ADD_MONTHS
    let totalMonths = 0;
    if (intervalParsed.year) {
      totalMonths += intervalParsed.year * 12;
    }
    if (intervalParsed.quarter) {
      totalMonths += intervalParsed.quarter * 3;
    }
    if (intervalParsed.month) {
      totalMonths += intervalParsed.month;
    }

    if (totalMonths !== 0) {
      res = `ADD_MONTHS(${res}, ${totalMonths})`;
    }

    // Handle week/day/hour/minute/second using NUMTODSINTERVAL
    const totalDays = this.intervalDays(intervalParsed);
    if (totalDays) {
      res = `${res} + NUMTODSINTERVAL(${totalDays}, 'DAY')`;
    }
    if (intervalParsed.hour) {
      res = `${res} + NUMTODSINTERVAL(${intervalParsed.hour}, 'HOUR')`;
    }
    if (intervalParsed.minute) {
      res = `${res} + NUMTODSINTERVAL(${intervalParsed.minute}, 'MINUTE')`;
    }
    if (intervalParsed.second) {
      res = `${res} + NUMTODSINTERVAL(${intervalParsed.second}, 'SECOND')`;
    }

    return res;
  }

  /**
   * Oracle subtraction uses ADD_MONTHS with negative values
   * and subtracts NUMTODSINTERVAL for time units
   */
  public subtractInterval(date: string, interval: string): string {
    const intervalParsed = parseSqlInterval(interval);
    let res = date;

    // Handle year/month/quarter using ADD_MONTHS with negative values
    let totalMonths = 0;
    if (intervalParsed.year) {
      totalMonths += intervalParsed.year * 12;
    }
    if (intervalParsed.quarter) {
      totalMonths += intervalParsed.quarter * 3;
    }
    if (intervalParsed.month) {
      totalMonths += intervalParsed.month;
    }

    if (totalMonths !== 0) {
      res = `ADD_MONTHS(${res}, ${-totalMonths})`;
    }

    // Handle week/day/hour/minute/second using NUMTODSINTERVAL with subtraction
    const totalDays = this.intervalDays(intervalParsed);
    if (totalDays) {
      res = `${res} - NUMTODSINTERVAL(${totalDays}, 'DAY')`;
    }
    if (intervalParsed.hour) {
      res = `${res} - NUMTODSINTERVAL(${intervalParsed.hour}, 'HOUR')`;
    }
    if (intervalParsed.minute) {
      res = `${res} - NUMTODSINTERVAL(${intervalParsed.minute}, 'MINUTE')`;
    }
    if (intervalParsed.second) {
      res = `${res} - NUMTODSINTERVAL(${intervalParsed.second}, 'SECOND')`;
    }

    return res;
  }

  // NUMTODSINTERVAL has no week unit
  protected intervalDays(interval: ReturnType<typeof parseSqlInterval>): number {
    return (interval.week || 0) * 7 + (interval.day || 0);
  }

  public dateBin(interval: string, source: string, origin: string): string {
    const parsed = parseSqlInterval(interval);
    const originTs = `TO_TIMESTAMP('${origin}', 'YYYY-MM-DD"T"HH24:MI:SS.FF3')`;

    const totalMonths = (parsed.year || 0) * 12 + (parsed.quarter || 0) * 3 + (parsed.month || 0);
    const totalSeconds = (parsed.week || 0) * 604800 + (parsed.day || 0) * 86400 +
      (parsed.hour || 0) * 3600 + (parsed.minute || 0) * 60 + (parsed.second || 0);

    // Pure month-based interval: bin with calendar-accurate month arithmetic.
    if (totalMonths > 0 && totalSeconds === 0) {
      return `ADD_MONTHS(${originTs}, FLOOR(MONTHS_BETWEEN(${source}, ${originTs}) / ${totalMonths}) * ${totalMonths})`;
    }

    // Pure fixed-length interval: bin with second arithmetic.
    // (CAST(... AS DATE) - CAST(... AS DATE)) yields a day count; * 86400 → seconds.
    if (totalSeconds > 0 && totalMonths === 0) {
      const diffSeconds = `(CAST(${source} AS DATE) - CAST(${originTs} AS DATE)) * 86400`;
      return `${originTs} + NUMTODSINTERVAL(FLOOR(${diffSeconds} / ${totalSeconds}) * ${totalSeconds}, 'SECOND')`;
    }

    throw new UserError(`Mixed month/second intervals are not supported for Oracle custom granularities: ${interval}`);
  }

  public seriesSql(timeDimension: BaseTimeDimension) {
    const values = timeDimension.timeSeries().map(
      ([from, to]) => `SELECT '${from}' f, '${to}' t FROM DUAL`
    ).join(' UNION ALL ');
    return `SELECT TO_TIMESTAMP(dates.f, 'YYYY-MM-DD"T"HH24:MI:SS.FF3') as ${this.escapeColumnName('date_from')}, ` +
      `TO_TIMESTAMP(dates.t, 'YYYY-MM-DD"T"HH24:MI:SS.FF3') as ${this.escapeColumnName('date_to')} ` +
      `FROM (${values}) dates`;
  }

  public sqlTemplates() {
    const templates = super.sqlTemplates();
    templates.functions.UTCTIMESTAMP = 'SYS_EXTRACT_UTC(SYSTIMESTAMP)';
    templates.functions.APPROXDISTINCT = 'APPROX_COUNT_DISTINCT({{ args_concat }})';
    // Oracle forbids `AS` before a table/subquery alias.
    templates.expressions.query_aliased = '{{ query }} {{ quoted_alias }}';
    // Oracle `/` on NUMBER keeps the fractional part; TRUNC drops decimal digits
    // (truncation toward zero), matching PostgreSQL integer division
    templates.expressions.int_division = 'TRUNC({{ left }} / {{ right }})';
    // Timestamp constants arrive as ISO-8601 UTC strings ('2021-01-01T00:00:00.000Z');
    // the 'T'/'Z' markers are consumed as literal chunks in the format mask. The base
    // template renders the value bare, which is invalid Oracle syntax
    templates.expressions.timestamp_literal = 'TO_TIMESTAMP(\'{{ value }}\', \'YYYY-MM-DD"T"HH24:MI:SS.FF3"Z"\')';
    // Oracle does not support positional GROUP BY — group by expressions.
    templates.statements.group_by_exprs = '{{ group_by | map(attribute=\'expr\') | join(\', \') }}';
    // No `AS` before the FROM subquery alias, and Oracle row-limiting syntax.
    templates.statements.select = '{% if ctes %} WITH \n' +
      '{{ ctes | join(\',\n\') }}\n' +
      '{% endif %}' +
      'SELECT {% if distinct %}DISTINCT {% endif %}' +
      '{{ select_concat | map(attribute=\'aliased\') | join(\', \') }} {% if from %}\n' +
      'FROM (\n' +
      '{{ from | indent(2, true) }}\n' +
      ') {{ from_alias }}{% elif from_prepared %}\n' +
      'FROM {{ from_prepared }}' +
      '{% endif %}' +
      '{% for join in joins %}\n{{ join }}{% endfor %}' +
      '{% if filter %}\nWHERE {{ filter }}{% endif %}' +
      '{% if group_by %}\nGROUP BY {{ group_by }}{% endif %}' +
      '{% if having %}\nHAVING {{ having }}{% endif %}' +
      '{% if order_by %}\nORDER BY {{ order_by | map(attribute=\'expr\') | join(\', \') }}{% endif %}' +
      '{% if offset is not none %}\nOFFSET {{ offset }} ROWS{% endif %}' +
      '{% if limit is not none %}\nFETCH NEXT {{ limit }} ROWS ONLY{% endif %}';
    // Oracle row-limiting syntax again: the base template ends a set operation with LIMIT.
    templates.statements.union = '{% for query in queries %}(\n' +
      '{{ query | indent(2, true) }}\n' +
      ')' +
      '{% if not loop.last %}\nUNION {% if not distinct %}ALL {% endif %}{% endif %}' +
      '{% endfor %}' +
      '{% if limit is not none %}\nFETCH NEXT {{ limit }} ROWS ONLY{% endif %}';
    // Oracle has no `::` cast and no `VALUES` row-constructor table source. Build the
    // series with TO_TIMESTAMP + UNION ALL SELECT ... FROM DUAL, and no `AS` before
    // the derived-table alias (Oracle forbids it). `seria` items are [from, to] pairs.
    templates.statements.time_series_select = 'SELECT TO_TIMESTAMP(dates.f, \'YYYY-MM-DD"T"HH24:MI:SS.FF3\') AS "date_from",\n' +
      'TO_TIMESTAMP(dates.t, \'YYYY-MM-DD"T"HH24:MI:SS.FF3\') AS "date_to" \n' +
      'FROM (\n' +
      '{% for time_item in seria %}' +
      'SELECT \'{{ time_item[0] }}\' f, \'{{ time_item[1] }}\' t FROM DUAL' +
      '{% if not loop.last %} UNION ALL\n{% endif %}' +
      '{% endfor %}' +
      ') dates';

    templates.expressions.like = '{{ expr }} {% if negated %}NOT {% endif %}LIKE {{ pattern }}{% if default_escape %} ESCAPE \'\\\'{% endif %}';
    delete templates.expressions.ilike;
    // Unconditional, unlike the `expressions.like` variant above: the native
    // planner's filter path never sets `default_escape`, so gating on it left
    // Oracle - which has no default LIKE escape character - applying the
    // planner's escaping with nothing to interpret it.
    templates.tesseract.ilike = 'LOWER({{ expr }}) {% if negated %}NOT {% endif %}LIKE LOWER({{ pattern }}) ESCAPE \'\\\'';
    // Same as timeStampCast and the range filters above, for the native planner; `lte`/`gt` stay as they are
    // because number filters share them.
    templates.tesseract.time_param_cast = 'CAST(TO_TIMESTAMP_TZ({{ expr }}, \'YYYY-MM-DD"T"HH24:MI:SS.FF"Z"\') AS DATE)';
    templates.filters.time_range_filter = '{{ column }} >= {{ from_timestamp }} AND {{ column }} < {{ to_timestamp }} + INTERVAL \'1\' SECOND';
    templates.filters.time_not_in_range_filter = '{{ column }} < {{ from_timestamp }} OR {{ column }} >= {{ to_timestamp }} + INTERVAL \'1\' SECOND';

    // Oracle has no `STRING` type (used by the default in CAST(... AS STRING),
    // e.g. the multi-column count() concatenation). CAST to VARCHAR2 requires a
    // length, so use the max standard VARCHAR2 size.
    templates.types.string = 'VARCHAR2(4000)';

    return templates;
  }

  public newFilter(filter: QueryFilterTreeItem) {
    return new OracleFilter(this, filter);
  }

  public unixTimestampSql() {
    // eslint-disable-next-line quotes
    return `((cast (systimestamp at time zone 'UTC' as date) - date '1970-01-01') * 86400)`;
  }

  /**
   * Oracle before 23ai rejects a SELECT without FROM (ORA-00923). With an external query class
   * everyRefreshKeySql() builds the key for the external database (e.g. Cube Store), which runs
   * it and has no DUAL.
   */
  public refreshKeySelect(sql: string): string {
    const select = super.refreshKeySelect(sql);
    return this.externalQueryClass ? select : `${select} FROM DUAL`;
  }

  public preAggregationTableName(cube: string, preAggregationName: string, skipSchema: boolean) {
    const name = super.preAggregationTableName(cube, preAggregationName, skipSchema);
    // The limit is the data source's, so it applies to the name there, whatever Cube Store's is
    const sourceName = this.sourcePreAggregationTableName(cube, preAggregationName, skipSchema);
    if (sourceName.length > 128) {
      throw new UserError(`Oracle can not work with table names that longer than 64 symbols. Consider using the 'sqlAlias' attribute in your cube and in your pre-aggregation definition for ${sourceName}.`);
    }
    return name;
  }
}
