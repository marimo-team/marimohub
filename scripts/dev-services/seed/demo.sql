CREATE TABLE reports (
    region text,
    month text,
    revenue numeric(12, 2) NOT NULL,
    orders integer NOT NULL,
    PRIMARY KEY (region, month)
);
COPY reports FROM '/samples/reports.csv' CSV HEADER;

CREATE VIEW monthly_sales AS
SELECT month, sum(revenue) AS revenue, sum(orders) AS orders,
       round(sum(revenue) / sum(orders), 2) AS average_order_value
FROM reports GROUP BY month;

CREATE ROLE analyst LOGIN PASSWORD 'local-reader';
GRANT SELECT ON reports, monthly_sales TO analyst;
