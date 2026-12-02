// Friendly 404 and 500 pages. In production the visitor never sees a stack trace or an internal
// message (they help attackers); the details go to the server log instead, without request data.
"use strict";

function notFound(req, res) {
  res.status(404).render("errors/404", { title: "Page not found", pageClass: "page-error" });
}

function errorHandler({ isProduction }) {
  // Express recognises an error handler by its 4 parameters, so `next` must stay in the signature.
  // eslint-disable-next-line no-unused-vars
  return (err, req, res, next) => {
    // Body-parser problems (too large, malformed) are the visitor's mistake, so answer 4xx.
    const status = Number.isInteger(err?.status) && err.status >= 400 && err.status < 500 ? err.status : 500;
    if (status === 500) {
      // Log the error name and message, never req.body. Stack only outside production logs.
      console.error(`Unhandled error on ${req.method} ${req.path}: ${err?.name}: ${err?.message}`);
      if (!isProduction && err?.stack) console.error(err.stack);
    }
    if (res.headersSent) return req.socket.destroy();
    res.status(status);
    if (status === 413) return res.render("errors/500", { title: "Too much data", heading: "That was too much to send", message: "Please shorten your message and try again.", pageClass: "page-error" });
    if (status !== 500) return res.render("errors/500", { title: "Something was wrong with that request", heading: "We couldn't read that request", message: "Please go back and try again.", pageClass: "page-error" });
    res.render("errors/500", {
      title: "Something went wrong",
      heading: "Something went wrong on our side",
      message: "We're sorry. Please try again in a few minutes.",
      pageClass: "page-error",
    });
  };
}

module.exports = { notFound, errorHandler };
