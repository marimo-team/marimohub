import { readFileSync } from 'node:fs';
import type { CreateNotebookInput } from '@marimo-hub/core';

function notebook(cells: string) {
	return `import marimo

app = marimo.App(width="medium")


@app.cell
def _():
    import marimo as mo
    return (mo,)


${cells}


if __name__ == "__main__":
    app.run()
`;
}

type DevNotebook = CreateNotebookInput & { cover?: URL };

const seed = new URL('../../../scripts/dev-services/seed/', import.meta.url);
function sample(file: string) {
	return readFileSync(new URL(`data/${file}`, seed), 'utf8').trim();
}

// Template copies carry only the source, so embed the small fixtures.
const reports = sample('reports.csv');
export const salesDashboard = {
	cover: new URL('covers/sales.png', seed),
	title: 'Regional sales dashboard',
	description: 'Switch between months to compare revenue and orders across four regions.',
	tags: ['sales', 'dashboard'],
	code: notebook(`@app.cell
def _():
    import csv
    reports = list(csv.DictReader("""${reports}""".splitlines()))
    return (reports,)


@app.cell
def _(mo, reports):
    month = mo.ui.dropdown(sorted({r["month"] for r in reports}), value="2026-02", label="Month")
    mo.vstack([mo.md("# Regional sales"), month])
    return (month,)


@app.cell
def _(mo, month, reports):
    _rows = [r for r in reports if r["month"] == month.value]
    _rows.sort(key=lambda r: float(r["revenue"]), reverse=True)
    _total = sum(float(r["revenue"]) for r in _rows)
    _orders = sum(int(r["orders"]) for r in _rows)
    mo.vstack([
        mo.hstack([mo.stat(f"\${_total:,.2f}", label="Revenue"), mo.stat(str(_orders), label="Orders")]),
        *[mo.md(f"**{r['region'].title()}**  {'▰' * round(float(r['revenue']) / 1000)}  \${float(r['revenue']):,.2f}") for r in _rows],
    ])
    return`),
} satisfies DevNotebook;

export const devNotebooks: DevNotebook[] = [
	{
		title: 'Welcome to marimohub',
		description: 'A small notebook for trying the local development stack.',
		tags: ['example'],
		readme:
			'# Welcome to marimohub\n\nEdit and run this notebook with the local compute backend.\n',
		code: notebook(`@app.cell
def _(mo):
    slider = mo.ui.slider(1, 10, value=5, label="Pick a number")
    slider
    return (slider,)


@app.cell
def _(mo, slider):
    mo.md(f"Your number squared is **{slider.value ** 2}**.")
    return`),
	},
	salesDashboard,
	{
		cover: new URL('covers/sql.png', seed),
		title: 'SQL for monthly sales',
		description:
			'Calculate average order value with SQLite, then try the same query in PostgreSQL.',
		tags: ['sql', 'sales'],
		code: notebook(`@app.cell
def _():
    import csv
    import sqlite3
    db = sqlite3.connect(":memory:")
    db.execute("CREATE TABLE reports (region TEXT, month TEXT, revenue REAL, orders INTEGER)")
    db.executemany("INSERT INTO reports VALUES (?, ?, ?, ?)", csv.reader("""${reports}""".splitlines()[1:]))
    return (db,)


@app.cell
def _(db, mo):
    _result = db.execute("""
        SELECT month, sum(orders) AS orders,
               round(sum(revenue) / sum(orders), 2) AS average_order_value
        FROM reports GROUP BY month ORDER BY month
    """)
    _fields = [col[0] for col in _result.description]
    mo.vstack([mo.md("# Monthly sales"), mo.ui.table([dict(zip(_fields, row)) for row in _result])])
    return`),
	},
	{
		cover: new URL('covers/events.png', seed),
		title: 'Product event explorer',
		description: 'Filter a JSON Lines event stream by action and inspect the matching records.',
		tags: ['events', 'json'],
		code: notebook(`@app.cell
def _():
    import json
    events = [json.loads(line) for line in '''${sample('events.jsonl')}'''.splitlines()]
    return (events,)


@app.cell
def _(events, mo):
    action = mo.ui.radio(sorted({e["name"] for e in events}), value="purchase", inline=True)
    mo.vstack([mo.md("# Product events"), action])
    return (action,)


@app.cell
def _(action, events, mo):
    mo.ui.table([e for e in events if e["name"] == action.value])
    return`),
	},
];
