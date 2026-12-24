import { reportColumnLabel, type ReportChart, type ReportRow } from './reportCharts.js';
import { resizeBrandLogo } from './brandLogo.js';
import { resolveAppUrl } from './api.js';
import type { Presentation } from './presentation.js';

export async function exportRowsToPdf(
  title: string,
  subtitle: string,
  rows: ReportRow[],
  chart: ReportChart | null = null,
  secondaryChart: ReportChart | null = null,
  branding?: Presentation,
) {
  const { jsPDF } = await import('jspdf');
  const doc = new jsPDF({ orientation: 'landscape', unit: 'pt', format: 'a4' });
  const margin = 36;
  const contentWidth = doc.internal.pageSize.getWidth() - 2 * margin;
  const pageBottom = doc.internal.pageSize.getHeight() - margin;
  const lineHeight = 10;
  let y = margin;
  let pageContentStart = 0;
  const logo = branding && (branding.logo || await resizeBrandLogo(resolveAppUrl('/app-logo.png')).catch(() => ''));

  const drawPageTitle = () => {
    doc.setTextColor(20);
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(15);
    let headerY = margin;
    if (branding) {
      let titleX = margin;
      if (logo) {
        try {
          const { width, height } = doc.getImageProperties(logo);
          const scale = 24 / Math.max(width, height);
          doc.addImage(logo, 'PNG', margin, margin - 10, width * scale, height * scale, 'brand-logo');
          titleX += 32;
        } catch { /* An invalid logo must not prevent the report from exporting. */ }
      }
      doc.setFontSize(10);
      doc.text([branding.company, branding.name, branding.subtitle].filter(Boolean).join(' / '), titleX, margin + 3, { maxWidth: contentWidth - (titleX - margin) });
      headerY += 28;
    }
    doc.setFontSize(15);
    doc.text(title, margin, headerY);
    doc.setTextColor(75);
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(9);
    const details = doc.splitTextToSize(subtitle, contentWidth) as string[];
    doc.text(details, margin, headerY + 16, { lineHeightFactor: lineHeight / 9 });
    y = headerY + 16 + details.length * lineHeight + 12;
    pageContentStart = y;
  };
  const addPage = () => {
    doc.addPage();
    drawPageTitle();
  };
  drawPageTitle();

  const renderChartSection = (c: ReportChart, color = '#0d597c') => {
    if (!c.points.length) return;
    const scale = Math.max(1, ...c.points.map((point) => point.value));
    const labelWidth = 170;
    const barWidth = contentWidth - labelWidth - 65;
    const drawChartTitle = () => {
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(11);
      doc.setTextColor(20);
      doc.text(`${c.title} (${c.unit})`, margin, y);
      y += 14;
    };
    drawChartTitle();
    for (const point of c.points) {
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(8);
      const label = point.label.replaceAll('≥', '>=').replaceAll('≤', '<=');
      const lines = doc.splitTextToSize(label, labelWidth - 10) as string[];
      const height = Math.max(15, lines.length * lineHeight + 3);
      if (y + height > pageBottom) {
        addPage();
        drawChartTitle();
        doc.setFont('helvetica', 'normal');
        doc.setFontSize(8);
      }
      doc.setTextColor(25);
      doc.text(lines, margin, y + 8, { lineHeightFactor: lineHeight / 8 });
      doc.setFillColor(235, 239, 245);
      doc.rect(margin + labelWidth, y, barWidth, 9, 'F');
      if (point.value > 0) {
        doc.setFillColor(point.color || color);
        doc.rect(margin + labelWidth, y, (point.value / scale) * barWidth, 9, 'F');
      }
      doc.text(String(point.value), margin + contentWidth, y + 8, { align: 'right' });
      y += height;
    }
    y += 16;
  };

  if (chart) renderChartSection(chart, branding?.charts.observed);
  if (secondaryChart) renderChartSection(secondaryChart, branding?.charts.expected);

  const keys = Object.keys(rows[0] ?? {});
  if (keys.length) {
    const columnWidth = contentWidth / keys.length;
    const inset = 4;
    const fontSize = 8;
    const writeCells = (cells: string[][]) => {
      cells.forEach((cell, index) => {
        if (cell.length) {
          doc.text(cell, margin + index * columnWidth + inset, y + 10, { lineHeightFactor: lineHeight / fontSize });
        }
      });
    };
    const columnHeaders = keys.map((key) => {
      doc.setFontSize(fontSize);
      doc.setFont('helvetica', 'bold');
      return doc.splitTextToSize(reportColumnLabel(key), columnWidth - 2 * inset) as string[];
    });
    const headerHeight = Math.max(...columnHeaders.map((cell) => cell.length)) * lineHeight + 6;
    const drawTableHeader = () => {
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(fontSize);
      doc.setTextColor(20);
      doc.setFillColor(226, 232, 240);
      doc.rect(margin, y, contentWidth, headerHeight, 'F');
      writeCells(columnHeaders);
      y += headerHeight;
      doc.setFont('helvetica', 'normal');
    };

    if (y + headerHeight + lineHeight + 6 > pageBottom) addPage();
    drawTableHeader();

    for (const [index, row] of rows.entries()) {
      const cells = keys.map((key) => doc.splitTextToSize(String(row[key] ?? ''), columnWidth - 2 * inset) as string[]);
      const rowLines = Math.max(1, ...cells.map((cell) => cell.length));
      const fullPageLines = Math.floor((pageBottom - pageContentStart - headerHeight - 6) / lineHeight);
      if (rowLines <= fullPageLines && y + rowLines * lineHeight + 6 > pageBottom) {
        addPage();
        drawTableHeader();
      }
      let offset = 0;
      while (offset < rowLines) {
        const availableLines = Math.floor((pageBottom - y - 6) / lineHeight);
        if (availableLines < 1) {
          addPage();
          drawTableHeader();
          continue;
        }
        const lines = Math.min(availableLines, rowLines - offset);
        const height = lines * lineHeight + 6;
        doc.setFillColor(index % 2 === 0 ? '#ffffff' : '#f3f4f6');
        doc.rect(margin, y, contentWidth, height, 'F');
        writeCells(cells.map((cell) => cell.slice(offset, offset + lines)));
        y += height;
        offset += lines;
      }
    }
  } else {
    doc.text('No records available for the selected filters.', margin, y);
  }

  const pageCount = doc.getNumberOfPages();
  for (let page = 1; page <= pageCount; page += 1) {
    doc.setPage(page);
    doc.setFontSize(8);
    doc.setTextColor(90);
    doc.text(`Page ${page} of ${pageCount}`, margin + contentWidth, pageBottom + 18, { align: 'right' });
  }
  doc.save(`${title.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/_$/, '')}.pdf`);
}
