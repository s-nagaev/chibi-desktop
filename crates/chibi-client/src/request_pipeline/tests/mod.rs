//! Tests for the request pipeline: backend path discovery, frame parsing,
//! dispatch fan-out, the models catalog, media attachments and the opt-in
//! per-request deadline.

mod attachments;
mod backend_path;
mod deadlines;
mod dispatch;
mod frames;
mod models;
