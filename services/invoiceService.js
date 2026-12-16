import { readFileSync } from "node:fs";
import { getStoreConfig } from "../config/stores.js";

const money = value => Number(value ?? 0).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const clean = value => String(value ?? "").replace(/\s+/g," ").trim();

export async function generateInvoicePDF(order) {
    const store = getStoreConfig(order.storeId);
    const { default: PDFDocument } = await import("pdfkit");
    const logo = readFileSync(new URL("../assets/brands/" + store.logoFile, import.meta.url));
    const reference = store.invoicePrefix + "-" + order.orderId;
    const doc = new PDFDocument({ size:"A4", margin:0, autoFirstPage:false, bufferPages:true,
        info:{Title:reference, Author:store.name} });
    const chunks = [];
    const result = new Promise((resolve,reject) => {
        doc.on("data", b => chunks.push(b));
        doc.on("end", () => resolve(Buffer.concat(chunks)));
        doc.on("error",reject);
    });
    const accent = store.id === "linen" ? "#16483E" : "#60324B";
    const ink = "#20272C", gray = "#505D67";
    const text = (value,x,y,width,size=10,bold=false,color=ink,align="left") =>
        doc.font(bold ? "Helvetica-Bold" : "Helvetica").fontSize(size).fillColor(color)
            .text(String(value),x,y,{width,align,lineGap:2});
    const height = (value,width,size=10) => doc.font("Helvetica").fontSize(size).heightOfString(value,{width,lineGap:2});
    const rule = y => doc.moveTo(40,y).lineTo(555,y).lineWidth(0.6).strokeColor("#D1DAD7").stroke();
    const date = new Date(order.createdAt).toLocaleDateString("en-GB",{day:"2-digit",month:"short",year:"numeric",timeZone:"Asia/Kolkata"});
    let y;
    function header(first) {
        doc.addPage();
        doc.rect(0,0,596,6).fill(accent);
        doc.image(logo,40,31,{fit:[130,62],align:"left",valign:"center"});
        text("INVOICE",290,32,265,22,true,accent,"right");
        text(reference,264,62,291,10,true,ink,"right");
        text(date,300,80,255,10,false,gray,"right");
        text(store.name,40,106,280,13,true,accent);
        text("Order " + order.orderId,320,108,235,10,true,ink,"right");
        rule(130);
        y=148;
        if (!first) return;
        const a = order.shippingAddress;
        const seller = [store.legalName,store.invoiceAddress,store.domain,store.supportEmail].map(clean).join("\n");
        const recipient = [[a.firstName,a.lastName].filter(Boolean).join(" "),a.address,a.landmark,
            [a.city,a.state,a.pincode].filter(Boolean).join(", "),a.phone].map(clean).filter(Boolean).join("\n");
        const bodyHeight = Math.max(height(seller,226),height(recipient,247));
        if (bodyHeight>500) throw new Error("Address too long for invoice");
        text("SELLER",40,y,226,9,true,accent);
        text("SHIP TO",308,y,247,9,true,accent);
        text(seller,40,y+18,226);
        text(recipient,308,y+18,247);
        y+=bodyHeight+34;
        const cod=order.payment.method==="cod";
        text(cod ? "Cash on delivery" : "Online payment",40,y,240,10,true,gray);
        text("All amounts in INR",325,y,230,10,false,gray,"right");
        y+=22;
    }
    function tableHead() {
        doc.rect(40,y,515,27).fill(accent);
        text("ITEM",50,y+9,215,9,true,"white");
        text("UNIT PRICE",277,y+9,90,9,true,"white","right");
        text("QTY",370,y+9,50,9,true,"white","right");
        text("AMOUNT",426,y+9,118,9,true,"white","right");
        y+=27;
    }
    header(true);
    if (y>670) header(false);
    tableHead();
    for(const item of order.items){
        const name=clean(item.name);
        const lineHeight=Math.max(36,height(name,220)+20);
        if(lineHeight>580)throw new Error("Item description too long for invoice");
        if(y+lineHeight>752){header(false);tableHead();}
        text(name,50,y+10,220);
        text(money(item.price),277,y+10,90,10,false,ink,"right");
        text(item.quantity,370,y+10,50,10,false,ink,"right");
        text(money(item.quantity*item.price),426,y+10,118,10,true,ink,"right");
        y+=lineHeight;rule(y);
    }
    if(y+130>760)header(false);
    y+=17;
    const {subtotal,shipping,discount,total}=order.pricing;
    for(const [label,value] of [["Subtotal",subtotal],["Shipping",shipping],["Discount",-discount]]){
        if(label==="Discount"&&!discount) continue;
        text(label,307,y,116,10,false,gray);
        text(money(value),426,y,118,10,false,ink,"right");
        y+=21;
    }
    doc.rect(298,y,257,34).fill("#F0F4F2");
    text("Total (INR)",307,y+10,112,12,true,accent);
    text(money(total),419,y+10,125,12,true,accent,"right");
    const pages=doc.bufferedPageRange().count;
    for(let p=0;p<pages;p++){
        doc.switchToPage(p);
        rule(781);
        text(store.name + "   /   " + store.supportEmail,40,795,413,9,false,gray);
        text("Page " + (p+1) + " of " + pages,457,795,98,9,true,accent,"right");
    }
    doc.end();
    return result;
}
export default {generateInvoicePDF};
