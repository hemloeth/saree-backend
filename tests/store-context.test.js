import test from "node:test";
import assert from "node:assert/strict";
import { getStore, getAllAllowedOrigins, STORES } from "../config/stores.js";
import { resolveStore, storeMiddleware } from "../middlewares/storeMiddleware.js";
import Order from "../models/orderModal.js";
import User from "../models/userModal.js";
import OTP from "../models/otpModel.js";
import Review from "../models/reviewModal.js";
const resolve = headers => resolveStore({headers})?.id;
test("headers, origin and referer must agree", () => {
  assert.equal(resolve({"x-store-id":" LINEN ",origin:"https://linensaree.com",referer:"https://www.linensaree.com/cart"}),"linen");
  assert.equal(resolve({referer:"https://www.handloomer.com/account"}),"handloomer");
  for(const headers of [{},{"x-store-id":""},{"x-store-id":"constructor"},{"x-store-id":"linen,handloomer"},
    {origin:"null"},{origin:"https://unknown.invalid","x-store-id":"linen"},
    {origin:"https://linensaree.com",referer:"https://handloomer.com"},
    {"x-store-id":"handloomer",origin:"https://linensaree.com"}]) assert.equal(resolve(headers),undefined);
});
test("shared backend must never select a storefront",()=>{
  for(const origin of ["https://sareeghar.com","https://www.sareeghar.com"]){
    assert.equal(resolve({origin}),undefined);
    assert.equal(resolve({origin,"x-store-id":"linen"}),undefined);
    assert.equal(resolve({referer:origin+"/api/"}),undefined);
  }
});
test("production aliases and local origins cannot overlap",()=>{
  for(const url of getAllAllowedOrigins()){
    assert.equal(Object.values(STORES).filter(s=>s.allowedOrigins.includes(url)).length,1);
  }
  assert.ok(Object.isFrozen(STORES.linen.allowedOrigins));
  assert.throws(()=>getStore(undefined));
  assert.throws(()=>getStore("bogus"));
});
test("global endpoints never silently select Handloomer",()=>{
  for(const path of ["/admin/stats","/admin-auth/send-otp","/order/admin/all","/order/webhook","/order/carrier-events"]){
    const req={path,method:"POST",headers:{}};
    let called=false;
    storeMiddleware(req,{},()=>{called=true});
    assert.ok(called);assert.equal(req.store,undefined);
  }
});
test("missing store stays missing on legacy records and customer writes require it",()=>{
  for(const model of [Order,User,OTP,Review]){
    assert.equal(model.hydrate({}).storeId,undefined);
    assert.ok(new model().validateSync()?.errors.storeId);
  }
  assert.equal(new User({role:"admin"}).validateSync()?.errors.storeId,undefined);
  assert.equal(new OTP({purpose:"admin_login"}).validateSync()?.errors.storeId,undefined);
});
