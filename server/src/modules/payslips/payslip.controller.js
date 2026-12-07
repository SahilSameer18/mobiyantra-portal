import {
  getPayslipDetails,
  listAdminPayslips,
  listMyPayslips,
  publishPayslip,
  readPayslipFile,
  correctPayslip,
  withdrawPayslip,
  republishPayslip,
} from "./payslip.service.js";

export const publishPayslipHandler = async (req, res) => {
  const abort = new AbortController();
  res.once("close", () => abort.abort());
  const data = await publishPayslip(
    {
      actorId: req.user.id,
      input: req.body,
      buffer: req.file?.buffer,
    },
    { signal: abort.signal },
  );
  if (!res.destroyed) {
    res.status(201).json({
      success: true,
      message: "Payslip published successfully",
      data,
    });
  }
};

export const correctPayslipHandler = async (req, res) => {
  const abort = new AbortController();
  res.once("close", () => abort.abort());
  const data = await correctPayslip(
    {
      actorId: req.user.id,
      payslipId: req.params.id,
      input: req.body,
      buffer: req.file?.buffer,
    },
    { signal: abort.signal },
  );
  if (!res.destroyed)
    res.json({ success: true, message: "Payslip corrected successfully", data });
};

export const withdrawPayslipHandler = async (req, res) => {
  const data = await withdrawPayslip({
    actorId: req.user.id,
    payslipId: req.params.id,
    input: req.body,
  });
  res.json({ success: true, message: "Payslip withdrawn successfully", data });
};

export const republishPayslipHandler = async (req, res) => {
  const abort = new AbortController();
  res.once("close", () => abort.abort());
  const data = await republishPayslip(
    { actorId: req.user.id, payslipId: req.params.id, input: req.body },
    { signal: abort.signal },
  );
  if (!res.destroyed)
    res.json({ success: true, message: "Payslip republished successfully", data });
};

export const listMyPayslipsHandler = async (req, res) => {
  const { payslips, pagination } = await listMyPayslips({
    actorId: req.user.id,
    query: req.query,
  });
  res.json({
    success: true,
    message: "Payslips retrieved",
    data: payslips,
    pagination,
  });
};

export const listAdminPayslipsHandler = async (req, res) => {
  const { payslips, pagination } = await listAdminPayslips({
    actorId: req.user.id,
    query: req.query,
  });
  res.json({
    success: true,
    message: "Payslips retrieved",
    data: payslips,
    pagination,
  });
};

export const getPayslipDetailsHandler = async (req, res) => {
  const data = await getPayslipDetails({
    actorId: req.user.id,
    payslipId: req.params.id,
    query: req.query,
  });
  res.json({
    success: true,
    message: "Payslip details retrieved",
    data,
  });
};

export const downloadPayslipFileHandler = async (req, res, next) => {
  const abort = new AbortController();
  res.once("close", () => abort.abort());
  try {
    const file = await readPayslipFile(
      {
        actorId: req.user.id,
        payslipId: req.params.id,
        query: req.query,
      },
      { signal: abort.signal },
    );
    if (file.stream.errored) throw file.stream.errored;
    const month = String(file.month).padStart(2, "0");
    const disposition = file.download ? "attachment" : "inline";
    res.set({
      "Content-Type": file.mimeType,
      "Content-Length": String(file.sizeBytes),
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Content-Disposition": `${disposition}; filename="payslip-${file.year}-${month}.pdf"`,
    });
    file.stream.once("error", (error) => {
      if (res.destroyed) return;
      if (!res.headersSent) {
        for (const header of [
          "Content-Type",
          "Content-Length",
          "Content-Disposition",
        ]) {
          res.removeHeader(header);
        }
      }
      next(error);
    });
    file.stream.pipe(res);
  } catch (error) {
    next(error);
  }
};
